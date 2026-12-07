import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cgroupHeadroomFrom, LINK_JOB_MEMORY_MB, linkJobs } from "./cloud-deploy";

const GiB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** A cgroup v2 tree under a temp root: `files` holds paths relative to it, such as `app/memory.max`. */
function cgroup(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "cgroup-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) write(join(root, path), text);
  return root;
}

describe("the process's own cgroup", () => {
  test("reads the limit of the cgroup from /proc/self/cgroup, not just the root", () => {
    const root = cgroup({
      "memory.max": "max",
      "memory.current": "0",
      "app/memory.max": String(GiB),
      "app/memory.current": String(512 * MB),
    });
    expect(cgroupHeadroomFrom("0::/app\n", root)).toBe(512 * MB);
  });

  test("walks up and keeps the tightest room under any limit", () => {
    const root = cgroup({
      "memory.max": String(8 * GiB),
      "memory.current": String(1 * GiB),
      "app/memory.max": String(3 * GiB),
      "app/memory.current": String(2.75 * GiB),
      "app/sub/memory.max": String(2 * GiB),
      "app/sub/memory.current": String(1 * GiB),
    });
    // app has 256 MB left, sub has 1 GiB, the root has 7 GiB.
    expect(cgroupHeadroomFrom("0::/app/sub\n", root)).toBe(256 * MB);
  });

  test("treats max and unreadable limits as no cap", () => {
    const root = cgroup({
      "memory.max": "max",
      "app/memory.max": "max",
      "app/memory.current": "0",
      "app/sub/memory.current": "0",
    });
    expect(cgroupHeadroomFrom("0::/app/sub\n", root)).toBeUndefined();
    expect(cgroupHeadroomFrom("0::/app/sub\n", cgroup({ "app/memory.current": "0" }))).toBeUndefined();
  });

  test("ignores a missing, cgroup v1 only or unparsable /proc/self/cgroup", () => {
    const root = cgroup({ "memory.max": String(GiB), "memory.current": "0" });
    expect(cgroupHeadroomFrom(undefined, root)).toBeUndefined();
    expect(cgroupHeadroomFrom("", root)).toBeUndefined();
    expect(cgroupHeadroomFrom("4:memory:/docker/abc\n1:name=systemd:/init.scope\n", root)).toBeUndefined();
    expect(cgroupHeadroomFrom("not what the kernel writes\n", root)).toBeUndefined();
  });

  test("refuses a path outside the cgroup root", () => {
    const root = cgroup({ "memory.max": String(GiB), "memory.current": "0" });
    expect(cgroupHeadroomFrom("0::/../../etc\n", root)).toBeUndefined();
  });

  test("reads the root when the process's cgroup is the root", () => {
    const root = cgroup({ "memory.max": String(GiB), "memory.current": String(768 * MB) });
    expect(cgroupHeadroomFrom("0::/\n", root)).toBe(256 * MB);
  });

  test("skips a level with no limit of its own and keeps walking", () => {
    const root = cgroup({
      "memory.max": String(4 * GiB),
      "memory.current": String(3 * GiB),
      "app/memory.current": "0",
      "app/sub/memory.current": "0",
    });
    expect(cgroupHeadroomFrom("0::/app/sub\n", root)).toBe(1 * GiB);
  });
});

describe("a jobs count the link can trust", () => {
  test("never plans a NaN or an infinite budget", () => {
    expect(linkJobs(8, NaN)).toBe(1);
    expect(linkJobs(NaN, 16 * GiB)).toBe(1);
    expect(linkJobs(8, 16 * GiB, NaN)).toBe(1);
    expect(Number.isFinite(linkJobs(8, 4 * GiB, LINK_JOB_MEMORY_MB))).toBe(true);
  });
});
