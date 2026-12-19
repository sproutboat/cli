import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { toolchainDownloadLine } from "./host-output";
import { kitZigHint } from "./sproutd-kit";

const hostKey = `${arch() === "arm64" ? "aarch64" : "x86_64"}-${platform() === "darwin" ? "macos" : "linux"}`;

describe("the first standalone build and its Zig", () => {
  const main = join(import.meta.dir, "main.ts");
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sb-zig-cli-"));
    await cp(join(import.meta.dir, "..", "examples", "hello"), join(root, "app"), { recursive: true });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const build = async (zigUrl: string, extra: string[] = [], command = ["build", "--standalone"]) => {
    const child = Bun.spawn([process.execPath, main, ...command, ...extra], {
      cwd: join(root, "app"),
      env: {
        ...process.env,
        HOME: join(root, "home"),
        SPROUTBOAT_NO_UPDATE_CHECK: "1",
        SPROUTBOAT_TOOLCHAIN_CACHE: join(root, "cache"),
        SPROUTBOAT_ZIG_URL: zigUrl,
        SPROUTBOAT_ZIG: "",
        CC: "",
        CXX: "",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };

  test("offline: one status line, then an error that says what to do, and nothing cached", async () => {
    const run = await build("http://127.0.0.1:1/zig.tar.xz");
    expect(run.code).toBe(1);
    expect(run.stdout.split("… first build      downloading the toolchain")).toHaveLength(2);
    expect(run.stdout).not.toContain("about 55 MB");
    expect(run.stdout).not.toContain("http://127.0.0.1:1/zig.tar.xz");
    expect(run.stdout).not.toContain(join(root, "cache"));
    expect(run.stderr).toContain("could not download pinned Zig");
    expect(run.stderr).toContain("Retry with a network connection");
    expect(run.stderr).toContain(join(root, "cache", `zig-archive-0.17.1-${hostKey}.tar.xz`));
    expect(run.stderr).toContain("SPROUTBOAT_ZIG_URL");
    expect(run.stderr).toContain("SPROUTBOAT_ZIG to a Zig 0.17.1 binary");
    expect(existsSync(join(root, "cache")) ? readdirSync(join(root, "cache")) : []).toEqual([]);
  }, 30_000);

  test("the default target prints the same first-build line once too", async () => {
    const run = await build("http://127.0.0.1:1/zig.tar.xz", [], ["build"]);
    expect(run.code).toBe(1);
    expect(run.stdout.split("… first build      downloading the toolchain")).toHaveLength(2);
  }, 30_000);

  test("-q hides the first-build line, keeping the error", async () => {
    const run = await build("http://127.0.0.1:1/zig.tar.xz", ["-q"]);
    expect(run.code).toBe(1);
    expect(run.stdout).not.toContain("first build");
    expect(run.stdout).not.toContain("downloading the toolchain");
    expect(run.stderr).toContain("could not download pinned Zig");
  }, 30_000);

  test("--verbose adds the URL, size and cache path under the first-build line", async () => {
    const zigUrl = "http://127.0.0.1:1/zig.tar.xz";
    const run = await build(zigUrl, ["--verbose"]);
    expect(run.code).toBe(1);
    expect(run.stdout.split("… first build      downloading the toolchain")).toHaveLength(2);
    expect(run.stdout).toContain(zigUrl);
    expect(run.stdout).toContain("about 55 MB");
    expect(run.stdout).toContain(join(root, "cache"));
  }, 30_000);

  test("--verbose and -q cannot be used together", async () => {
    const run = await build("http://127.0.0.1:1/zig.tar.xz", ["--verbose", "-q"]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("--verbose and -q cannot be used together");
  }, 30_000);

  test("a download that does not match the pinned SHA-256 is refused", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("not zig") });
    try {
      const run = await build(`http://127.0.0.1:${server.port}/zig.tar.xz`);
      expect(run.code).toBe(1);
      expect(run.stdout).toContain("… first build      downloading the toolchain");
      expect(run.stderr).toContain("Zig archive sha256 mismatch, refused and not cached");
      expect(run.stderr).toContain("expected");
      expect(readdirSync(join(root, "cache"))).toEqual([]);
    } finally {
      await server.stop(true);
    }
  }, 30_000);
});

describe("the status line and the kit's Zig hint", () => {
  test("the first-build line is the one deploy --host prints", () => {
    expect(toolchainDownloadLine({ verbosity: "normal", color: false })).toBe(
      "… first build      downloading the toolchain",
    );
  });

  test("a failed kit compile with no Zig in the cache names the ways out", () => {
    const hint = kitZigHint("2099.01.01", {}, join(tmpdir(), "no-such-home"));
    expect(hint).toContain("retry with a network connection");
    expect(hint).toContain(`zig-archive-0.17.1-${hostKey}.tar.xz`);
    expect(hint).toContain("SPROUTD_ZIG");
  });

  test("and says nothing when SPROUTD_ZIG is set, as the kit then does not download", () => {
    expect(kitZigHint("2099.01.01", { SPROUTD_ZIG: "/opt/zig/zig" })).toBeUndefined();
  });
});
