import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { withLog, type DevLogEvent } from "./log";
import {
  ensureZig,
  ensureZigArchive,
  inspectToolchain,
  resolveHostCompiler,
  ZIG_VERSION,
  ZigToolchainError,
} from "./toolchain";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(zig = "#!/bin/sh\necho fixture zig\n"): Promise<{ archive: string; sha256: string }> {
  const root = await mkdtemp(join(tmpdir(), "sb-zig-fixture-"));
  temporary.push(root);
  const source = join(root, `zig-x86_64-linux-${ZIG_VERSION}`);
  await mkdir(source);
  await writeFile(join(source, "zig"), zig);
  const archive = join(root, "zig.tar.xz");
  const tar = Bun.spawn(["tar", "-cJf", archive, "-C", root, basename(source)], { stderr: "pipe" });
  const [code, stderr] = await Promise.all([tar.exited, new Response(tar.stderr).text()]);
  if (code !== 0) throw new Error(`could not create fixture: ${stderr}`);
  return {
    archive,
    sha256: createHash("sha256")
      .update(await readFile(archive))
      .digest("hex"),
  };
}

test("Zig acquisition is atomic, shared concurrently, and warm-cache offline", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-cache-"));
  temporary.push(cacheRoot);
  let requests = 0;
  const options = {
    cacheRoot,
    platform: "x86_64-linux" as const,
    url: "fixture",
    expectedSha256: sha256,
    validate: false,
    fetcher: async () => {
      requests += 1;
      await Bun.sleep(5);
      return new Response(Bun.file(archive));
    },
  };
  const bins = await Promise.all(Array.from({ length: 8 }, () => ensureZig(options)));
  expect(new Set(bins).size).toBe(1);
  expect(requests).toBe(1);
  expect((await readdir(cacheRoot)).filter((name) => name.startsWith(".zig-"))).toEqual([]);
  await ensureZig({
    ...options,
    fetcher: async () => {
      throw new Error("offline fetch must not run");
    },
  });
});

test("resolveHostCompiler prefers CC/AR overrides and never touches Zig for them", async () => {
  const originalCc = process.env.CC;
  const originalCxx = process.env.CXX;
  const originalAr = process.env.AR;
  process.env.CC = "/does/not/exist/cc";
  process.env.CXX = "/does/not/exist/c++";
  process.env.AR = "/does/not/exist/ar";
  try {
    // Presence, not existence, is what gates the fallback (matches every other
    // override in this file) — a bogus but *set* CC/AR must still short-circuit
    // before ensureZig ever runs, which a hang or network call here would betray.
    const compiler = await resolveHostCompiler();
    expect(compiler).toEqual({
      cc: ["/does/not/exist/cc"],
      cxx: ["/does/not/exist/c++"],
      ar: ["/does/not/exist/ar"],
      usingZig: false,
    });
  } finally {
    if (originalCc === undefined) delete process.env.CC;
    else process.env.CC = originalCc;
    if (originalCxx === undefined) delete process.env.CXX;
    else process.env.CXX = originalCxx;
    if (originalAr === undefined) delete process.env.AR;
    else process.env.AR = originalAr;
  }
});

test("a corrupt unpacked Zig is replaced from the cached archive with no new download", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-corrupt-"));
  temporary.push(cacheRoot);
  let requests = 0;
  const options = {
    cacheRoot,
    platform: "x86_64-linux" as const,
    url: "fixture",
    expectedSha256: sha256,
    validate: false,
    fetcher: async () => {
      requests += 1;
      return new Response(Bun.file(archive));
    },
  };
  const bin = await ensureZig(options);
  await writeFile(bin, "corrupt");
  await ensureZig(options);
  expect(requests).toBe(1);
  expect(await readFile(bin, "utf8")).toContain("fixture zig");
});

test("Zig integrity and download failures publish no cache entry", async () => {
  const { archive } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-failure-"));
  temporary.push(cacheRoot);
  const integrity = await ensureZig({
    cacheRoot,
    platform: "x86_64-linux",
    url: "fixture",
    expectedSha256: "0".repeat(64),
    fetcher: async () => new Response(Bun.file(archive)),
  }).catch((cause: unknown) => cause);
  expect(integrity).toBeInstanceOf(ZigToolchainError);
  if (!(integrity instanceof ZigToolchainError)) throw integrity;
  expect(integrity.kind).toBe("integrity");
  let attempts = 0;
  const download = await ensureZig({
    cacheRoot,
    platform: "x86_64-linux",
    url: "fixture",
    fetcher: async () => {
      attempts += 1;
      throw new Error("offline");
    },
  }).catch((cause: unknown) => cause);
  expect(download).toBeInstanceOf(ZigToolchainError);
  if (!(download instanceof ZigToolchainError)) throw download;
  expect(download.kind).toBe("download");
  expect(attempts).toBe(2);
  expect(await readdir(cacheRoot)).toEqual([]);
});

test("Zig falls back across community mirrors to ziglang.org", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-mirror-"));
  temporary.push(cacheRoot);
  const seen: string[] = [];
  const bin = await ensureZig({
    cacheRoot,
    platform: "x86_64-linux",
    expectedSha256: sha256,
    validate: false, // testing mirror fallback, not the fake fixture's ability to compile
    fetcher: async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("community-mirrors.txt")) return new Response("https://mirror.example/zig/\n");
      if (url.startsWith("https://mirror.example/")) throw new Error("mirror down");
      if (url.startsWith(`https://ziglang.org/download/${ZIG_VERSION}/`)) return new Response(Bun.file(archive));
      throw new Error(`unexpected url ${url}`);
    },
  });
  expect(await readFile(bin, "utf8")).toContain("fixture zig");
  expect(seen.some((u) => u.endsWith("community-mirrors.txt"))).toBe(true);
  expect(seen.some((u) => u === `https://mirror.example/zig/zig-x86_64-linux-${ZIG_VERSION}.tar.xz`)).toBe(true);
  expect(seen.some((u) => u.startsWith(`https://ziglang.org/download/${ZIG_VERSION}/`))).toBe(true);
});

test("the legacy unsuffixed Zig cache directory is removed", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-legacy-"));
  temporary.push(cacheRoot);
  const legacy = join(cacheRoot, `zig-${ZIG_VERSION}`);
  await mkdir(legacy);
  await writeFile(join(legacy, "zig"), "old layout");
  await ensureZig({
    cacheRoot,
    platform: "x86_64-linux",
    url: "fixture",
    expectedSha256: sha256,
    validate: false, // testing legacy-cache cleanup, not the fake fixture's ability to compile
    fetcher: async () => new Response(Bun.file(archive)),
  });
  expect(existsSync(legacy)).toBe(false);
});

test("an unusable pinned Zig is classified before it can publish a cache", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-compiler-"));
  temporary.push(cacheRoot);
  const error = await ensureZig({
    cacheRoot,
    platform: "x86_64-linux",
    url: "fixture",
    expectedSha256: sha256,
    fetcher: async () => new Response(Bun.file(archive)),
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ZigToolchainError);
  if (!(error instanceof ZigToolchainError)) throw error;
  expect(error.kind).toBe("compiler");
  expect((await readdir(cacheRoot)).some((name) => name.startsWith(`zig-${ZIG_VERSION}-`))).toBe(false);
});

test("managed Zig validation exercises the C cross-compiler Sproutboat uses", async () => {
  const { archive, sha256 } = await fixture(`#!/bin/sh
test "$1" = cc || exit 8
while test "$#" -gt 0; do
  if test "$1" = -o; then
    shift
    : > "$1"
    exit 0
  fi
  shift
done
exit 9
`);
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-c-"));
  temporary.push(cacheRoot);
  const bin = await ensureZig({
    cacheRoot,
    platform: "x86_64-linux",
    url: "fixture",
    expectedSha256: sha256,
    fetcher: async () => new Response(Bun.file(archive)),
  });
  expect(await Bun.file(bin).exists()).toBe(true);
  // SAFETY: this manifest was written by the cache acquisition under test.
  const manifest = JSON.parse(
    await readFile(join(cacheRoot, `zig-${ZIG_VERSION}-x86_64-linux`, ".sproutboat-complete"), "utf8"),
  ) as { cValidated?: boolean };
  expect(manifest.cValidated).toBe(true);
});

test("an interrupted Zig lock is recovered", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-lock-"));
  temporary.push(cacheRoot);
  const lock = join(cacheRoot, `zig-${ZIG_VERSION}-x86_64-linux.lock`);
  await mkdir(lock);
  const stale = new Date(Date.now() - 10 * 60_000);
  await utimes(lock, stale, stale);
  const bin = await ensureZig({
    cacheRoot,
    platform: "x86_64-linux",
    url: "fixture",
    expectedSha256: sha256,
    validate: false,
    fetcher: async () => new Response(Bun.file(archive)),
  });
  expect(await readFile(bin, "utf8")).toContain("fixture zig");
  expect((await readdir(cacheRoot)).some((name) => name.endsWith(".lock"))).toBe(false);
});

test("toolchain doctor inspection is non-mutating and identifies every managed cache", () => {
  const report = inspectToolchain();
  expect(report.host).toBe(`${process.arch}/${process.platform}`);
  expect(report.porffor.version).toMatch(/^alpha-\d+ \(\w+\)$/);
  expect(report.zig.version).toBe(ZIG_VERSION);
  expect(report.sqlite.path).toContain("sqlite-");
  expect(report.bearssl.path).toContain("bearssl-");
  expect(report.prerequisites.tar).not.toBeUndefined();
});

const archiveName = `zig-archive-${ZIG_VERSION}-x86_64-linux.tar.xz`;

test("the first build downloads Zig once, announces it once, and keeps the archive in the shared cache", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-first-"));
  temporary.push(cacheRoot);
  const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(archive)) });
  try {
    let announced = 0;
    const bin = await ensureZig({
      cacheRoot,
      platform: "x86_64-linux",
      url: `http://127.0.0.1:${server.port}/zig.tar.xz`,
      expectedSha256: sha256,
      validate: false,
      onDownload: () => {
        announced += 1;
      },
    });
    expect(await readFile(bin, "utf8")).toContain("fixture zig");
    expect(announced).toBe(1);
    expect(existsSync(join(cacheRoot, archiveName))).toBe(true);
  } finally {
    await server.stop(true);
  }
});

test("the default log gets one toolchainDownload notice with URL, size and cache path, and nothing on a cached Zig", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-log-"));
  temporary.push(cacheRoot);
  const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(archive)) });
  try {
    const url = `http://127.0.0.1:${server.port}/zig.tar.xz`;
    const events: DevLogEvent[] = [];
    await withLog(
      (event) => events.push(event),
      () =>
        ensureZig({
          cacheRoot,
          platform: "x86_64-linux",
          url,
          expectedSha256: sha256,
          validate: false,
        }),
    );
    const notices = events.filter((event) => event.kind === "info" && event.toolchainDownload === true);
    expect(notices).toHaveLength(1);
    const notice = notices[0];
    if (notice?.kind !== "info") throw new Error("expected one toolchain download notice");
    expect(notice.message).toContain(url);
    expect(notice.message).toContain("about 55 MB");
    expect(notice.message).toContain(cacheRoot);
    const warm: DevLogEvent[] = [];
    await withLog(
      (event) => warm.push(event),
      () =>
        ensureZig({
          cacheRoot,
          platform: "x86_64-linux",
          expectedSha256: sha256,
          validate: false,
          fetcher: async () => {
            throw new Error("offline fetch must not run");
          },
        }),
    );
    expect(warm).toEqual([]);
  } finally {
    await server.stop(true);
  }
});

test("a cached Zig downloads nothing and says nothing", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-cached-"));
  temporary.push(cacheRoot);
  const base = { cacheRoot, platform: "x86_64-linux" as const, expectedSha256: sha256, validate: false };
  await ensureZig({ ...base, url: "fixture", fetcher: async () => new Response(Bun.file(archive)) });
  let fetched = 0;
  let announced = 0;
  const offline = {
    ...base,
    onDownload: () => {
      announced += 1;
    },
    fetcher: async () => {
      fetched += 1;
      throw new Error("offline");
    },
  };
  await ensureZig(offline);
  await rm(join(cacheRoot, `zig-${ZIG_VERSION}-x86_64-linux`), { recursive: true, force: true });
  await ensureZig(offline);
  expect(fetched).toBe(0);
  expect(announced).toBe(0);
});

test("a download that does not match the pinned SHA-256 is refused and cached nowhere", async () => {
  const { archive } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-refused-"));
  temporary.push(cacheRoot);
  const error = await ensureZigArchive("x86_64-linux", {
    cacheRoot,
    url: "fixture",
    expectedSha256: "0".repeat(64),
    fetcher: async () => new Response(Bun.file(archive)),
    onDownload: () => {},
  }).catch((cause: unknown) => cause);
  if (!(error instanceof ZigToolchainError)) throw error;
  expect(error.kind).toBe("integrity");
  expect(error.message).toContain("sha256 mismatch, refused and not cached");
  expect(await readdir(cacheRoot)).toEqual([]);
});

test("a cached archive that no longer matches is not trusted", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-tampered-"));
  temporary.push(cacheRoot);
  await writeFile(join(cacheRoot, archiveName), "not the archive");
  let fetched = 0;
  const path = await ensureZigArchive("x86_64-linux", {
    cacheRoot,
    url: "fixture",
    expectedSha256: sha256,
    fetcher: async () => {
      fetched += 1;
      return new Response(Bun.file(archive));
    },
    onDownload: () => {},
  });
  expect(fetched).toBe(1);
  expect(path).toBe(join(cacheRoot, archiveName));
  expect(await Bun.file(path).arrayBuffer()).toEqual(await Bun.file(archive).arrayBuffer());
});

test("offline, the error says what to do and caches nothing", async () => {
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-offline-"));
  temporary.push(cacheRoot);
  const error = await ensureZig({
    cacheRoot,
    platform: "x86_64-linux",
    url: "http://127.0.0.1:1/zig.tar.xz",
    timeoutMs: 2_000,
    onDownload: () => {},
  }).catch((cause: unknown) => cause);
  if (!(error instanceof ZigToolchainError)) throw error;
  expect(error.kind).toBe("download");
  expect(error.message).toContain("could not download pinned Zig");
  expect(error.message).toContain("Retry with a network connection");
  expect(error.message).toContain(join(cacheRoot, archiveName));
  expect(error.message).toContain("SPROUTBOAT_ZIG_URL");
  expect(error.message).toContain("SPROUTBOAT_ZIG to a Zig");
  expect(await readdir(cacheRoot)).toEqual([]);
});

test("an archive the sproutd kit already downloaded is reused, not fetched again", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-kit-"));
  temporary.push(cacheRoot);
  const kitArchives = join(cacheRoot, "sproutd-kit", "compile-2026.12.14", "archives");
  await mkdir(kitArchives, { recursive: true });
  await Bun.write(join(kitArchives, `zig-x86_64-linux-${ZIG_VERSION}.tar.xz`), Bun.file(archive));
  let fetched = 0;
  const bin = await ensureZig({
    cacheRoot,
    platform: "x86_64-linux",
    expectedSha256: sha256,
    validate: false,
    onDownload: () => {
      fetched += 1;
    },
  });
  expect(await readFile(bin, "utf8")).toContain("fixture zig");
  expect(fetched).toBe(0);
  expect(existsSync(join(cacheRoot, archiveName))).toBe(true);
});

test("SPROUTBOAT_ZIG_URL accepts a file:// URL for an offline machine", async () => {
  const { archive, sha256 } = await fixture();
  const cacheRoot = await mkdtemp(join(tmpdir(), "sb-zig-file-"));
  temporary.push(cacheRoot);
  const saved = process.env.SPROUTBOAT_ZIG_URL;
  process.env.SPROUTBOAT_ZIG_URL = `file://${archive}`;
  try {
    const path = await ensureZigArchive("x86_64-linux", { cacheRoot, expectedSha256: sha256, onDownload: () => {} });
    expect(existsSync(path)).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.SPROUTBOAT_ZIG_URL;
    else process.env.SPROUTBOAT_ZIG_URL = saved;
  }
});
