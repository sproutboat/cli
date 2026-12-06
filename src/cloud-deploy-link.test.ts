import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compileModule,
  cgroupHeadroom,
  darwinAvailableBytes,
  LINK_JOB_MEMORY_MB,
  linkDefaultEnv,
  linkFreeBytes,
  linkJobs,
} from "./cloud-deploy";

const GiB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

describe("the split link's jobs count", () => {
  test("uses one job per core while free memory allows it", () => {
    expect(linkJobs(8, 16 * GiB)).toBe(8);
    expect(linkJobs(4, 8 * GiB)).toBe(4);
    expect(linkJobs(1, 16 * GiB)).toBe(1);
  });

  test("caps by free memory, one job budget for each", () => {
    // 1.5 GiB fits three 400 MB jobs and not four.
    expect(linkJobs(8, 1.5 * GiB)).toBe(3);
    expect(linkJobs(16, 3 * GiB)).toBe(7);
    expect(linkJobs(8, LINK_JOB_MEMORY_MB * MB)).toBe(1);
  });

  test("never falls below one job, however little memory is free", () => {
    expect(linkJobs(8, 100 * MB)).toBe(1);
    expect(linkJobs(8, 0)).toBe(1);
  });

  test("takes an explicit job budget", () => {
    expect(linkJobs(8, 4 * GiB, 1024)).toBe(4);
    expect(linkJobs(8, 4 * GiB, 0)).toBe(8);
  });
});

describe("the link defaults the CLI passes to sproutd's compile", () => {
  test("are the Cloud builder's: split at 1024 KB, jobs from cores and free memory", () => {
    expect(linkDefaultEnv({}, 8, 16 * GiB)).toEqual({
      SPROUTD_LINK_SPLIT_KB: "1024",
      SPROUTD_LINK_JOBS: "8",
    });
  });

  test("scale the jobs down on a small machine", () => {
    expect(linkDefaultEnv({}, 8, 1.2 * GiB)).toEqual({
      SPROUTD_LINK_SPLIT_KB: "1024",
      SPROUTD_LINK_JOBS: "3",
    });
  });

  test("leave a setting the user made alone, including 0 to link as one unit", () => {
    expect(linkDefaultEnv({ SPROUTD_LINK_SPLIT_KB: "0" }, 8, 16 * GiB)).toEqual({ SPROUTD_LINK_JOBS: "8" });
    expect(linkDefaultEnv({ SPROUTD_LINK_JOBS: "2" }, 8, 16 * GiB)).toEqual({ SPROUTD_LINK_SPLIT_KB: "1024" });
    expect(linkDefaultEnv({ SPROUTD_LINK_SPLIT_KB: "2048", SPROUTD_LINK_JOBS: "3" }, 8, 16 * GiB)).toEqual({});
    // An empty value is the user's value too: sproutd reads it as 0, so the CLI does not put 1024 back.
    expect(linkDefaultEnv({ SPROUTD_LINK_SPLIT_KB: "" }, 8, 16 * GiB)).toEqual({ SPROUTD_LINK_JOBS: "8" });
  });

  test("read a real free-memory figure", () => {
    expect(linkFreeBytes()).toBeGreaterThan(0);
  });
});

describe("the free-memory reading", () => {
  test("macOS counts free, inactive, speculative and purgeable pages", () => {
    const vmStat = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                                4133.",
      "Pages active:                            276095.",
      "Pages inactive:                          256284.",
      "Pages speculative:                        19147.",
      "Pages purgeable:                            898.",
    ].join("\n");
    expect(darwinAvailableBytes(vmStat)).toBe((4133 + 256284 + 19147 + 898) * 16384);
    // The pages a running app can get are those four; active and wired are in use.
    expect(darwinAvailableBytes(vmStat)).not.toBe((4133 + 276095 + 256284) * 16384);
  });

  test("macOS says nothing without a page size or the page counters", () => {
    expect(darwinAvailableBytes("Pages free: 100.")).toBeUndefined();
    expect(darwinAvailableBytes("Mach Virtual Memory Statistics: (page size of 16384 bytes)")).toBeUndefined();
  });

  test("a cgroup's limit caps what the link may plan", () => {
    expect(cgroupHeadroom("max", "100")).toBeUndefined();
    expect(cgroupHeadroom(undefined, undefined)).toBeUndefined();
    expect(cgroupHeadroom("", "100")).toBeUndefined();
    expect(cgroupHeadroom("not a number", "100")).toBeUndefined();
    expect(cgroupHeadroom("1073741824", "536870912")).toBe(536870912);
    // Already over the limit: no headroom rather than a negative count.
    expect(cgroupHeadroom("1073741824", "2000000000")).toBe(0);
  });
});

describe("compileModule", () => {
  test("passes the link defaults to compile-app and keeps the user's own values", async () => {
    const work = mkdtempSync(join(tmpdir(), "link-env-"));
    const sproutd = join(work, "sproutd");
    const generation = join(work, "gen");
    const out = join(work, "out.so");
    mkdirSync(join(sproutd, "build"), { recursive: true });
    mkdirSync(generation);
    writeFileSync(join(generation, "manifest.json"), "{}");
    writeFileSync(
      join(sproutd, "build", "compile-app.ts"),
      `import { writeFileSync } from "node:fs";
const out = process.argv[4];
writeFileSync(out, JSON.stringify({ split: process.env.SPROUTD_LINK_SPLIT_KB, jobs: process.env.SPROUTD_LINK_JOBS }));
`,
    );
    const saved = { split: process.env.SPROUTD_LINK_SPLIT_KB, jobs: process.env.SPROUTD_LINK_JOBS };
    const link = () =>
      compileModule({
        project: "hello",
        emit: async () => "/unit/sprout.generated.js",
        sproutd,
        generation,
        out,
        bun: process.execPath,
      }).then(async () => JSON.parse(await Bun.file(out).text()));
    try {
      delete process.env.SPROUTD_LINK_SPLIT_KB;
      delete process.env.SPROUTD_LINK_JOBS;
      const defaults = await link();
      expect(defaults.split).toBe("1024");
      expect(Number(defaults.jobs)).toBeGreaterThanOrEqual(1);

      process.env.SPROUTD_LINK_SPLIT_KB = "0";
      process.env.SPROUTD_LINK_JOBS = "2";
      expect(await link()).toEqual({ split: "0", jobs: "2" });
    } finally {
      if (saved.split === undefined) delete process.env.SPROUTD_LINK_SPLIT_KB;
      else process.env.SPROUTD_LINK_SPLIT_KB = saved.split;
      if (saved.jobs === undefined) delete process.env.SPROUTD_LINK_JOBS;
      else process.env.SPROUTD_LINK_JOBS = saved.jobs;
      rmSync(work, { recursive: true, force: true });
    }
  });
});
