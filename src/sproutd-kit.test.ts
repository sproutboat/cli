import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  arm64Missing,
  boxArch,
  checksumFrom,
  KIT_VERSION,
  kitArch,
  kitAssetName,
  kitCompatNotes,
  kitCompileCache,
  needsZigDownload,
  parseKitRefusals,
  moduleArchRefusal,
  parseSproutdArch,
  readKitManifest,
  resolveSproutdKit,
  runKitCompile,
} from "./sproutd-kit";

const MAIN = join(import.meta.dir, "main.ts");
const VERSION = "2026.12.22";

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** The kit's entry as a fake: same interface, writes the same three files, refuses by name so a test can drive exit 2. */
const FAKE_COMPILE = `#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const argv = process.argv.slice(2);
const value = (name) => {
  const at = argv.indexOf(name);
  return at < 0 ? undefined : argv[at + 1];
};
const wrangler = resolve(value("--wrangler") ?? "");
const out = resolve(value("--out") ?? "");
const cache = resolve(value("--cache") ?? "");
const config = JSON.parse(readFileSync(wrangler, "utf8"));
if (config.name === "refused-app") {
  console.error(JSON.stringify({ field: "hyperdrive", reason: "sproutd has no Hyperdrive engine" }));
  process.exit(2);
}
if (config.name === "two-refusals") {
  console.error(JSON.stringify({ field: "workflow", reason: "sproutd has no Workflows" }));
  console.error("a progress line that is not a refusal");
  console.error(JSON.stringify({ field: "tls", reason: "sproutd has no TLS" }));
  process.exit(2);
}
if (config.name === "broken-app") {
  console.error("the compiler crashed");
  process.exit(1);
}
if (config.name === "abi-app") {
  console.error(JSON.stringify({ field: "abi", reason: "the app compiles the shared runtime differently from this generation in: commonFunctions" }));
  process.exit(2);
}
if (config.name === "compat-app") {
  console.error("compat: 2026-11-17 is Cloudflare's date: the build uses 2026-11-22 (the kit's pinned Zig)");
}
mkdirSync(out, { recursive: true });
mkdirSync(cache, { recursive: true });
writeFileSync(join(cache, "argv.json"), JSON.stringify(argv));
if (config.name === "x86-elf-app") {
  // An ELF header whose e_machine is x86-64 (0x3e): a kit that links for the wrong machine.
  const head = new Uint8Array(64);
  head.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  head[18] = 0x3e;
  writeFileSync(join(out, "module.so"), head);
} else writeFileSync(join(out, "module.so"), "module for " + config.name + "\\n");
writeFileSync(join(out, "wrangler.jsonc"), readFileSync(wrangler));
const vars = Object.keys(config.vars ?? {});
writeFileSync(
  join(out, "build.json"),
  JSON.stringify({
    schema: 1,
    name: config.name,
    compatibilityDate: config.compatibility_date ?? "2026-11-18",
    bindings: { kv: [], d1: [], r2: [], queues: [], durableObjects: [], services: [], secrets: vars, crons: [] },
    vars: { env: vars, baked: {} },
  }),
);
console.log(JSON.stringify({ out, changed: true }));
`;

/** A fake kit; `target` is the manifest's Zig target (none, as in a kit from before arm64, means x86-64). */
function makeKit(dir: string, version: string, target?: string): string {
  mkdirSync(join(dir, "generation"), { recursive: true });
  writeFileSync(join(dir, "compile"), FAKE_COMPILE);
  // The Bun the tests run on: the kit's generation names it, so the CLI runs the kit on it and downloads nothing.
  writeFileSync(join(dir, "generation", "manifest.json"), JSON.stringify({ bunVersion: Bun.version }));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      version,
      abi: "0".repeat(64),
      // JSON.stringify leaves an undefined target out, as an old kit's manifest has none.
      target,
      generationDigests: {},
      runtime: "bun",
      hostTargets: ["linux-x64"],
      files: { compile: sha256(FAKE_COMPILE) },
    }),
  );
  return dir;
}

function tarballOf(kitDir: string, out: string): string {
  // The release tarball holds `sproutd-kit-<version>/`, not the files at its root.
  const run = Bun.spawnSync(["tar", "-czf", out, "-C", dirname(kitDir), basename(kitDir)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return out;
}

/** A kit directory named and packed the way the release packs it, so the download path sees the real layout. */
function packedKit(label: string, version: string, target?: string): string {
  const staging = join(root, `pack-${label}`);
  const name = target?.startsWith("aarch64") ? `sproutd-kit-${version}-linux-arm64` : `sproutd-kit-${version}`;
  const dir = makeKit(join(staging, name), version, target);
  return tarballOf(dir, join(staging, `${name}.tar.gz`));
}

type Served = Map<string, { file: string } | { text: string }>;
type Server = {
  base: string;
  hits: string[];
  stop: () => void;
};

function serve(files: Served): Server {
  const hits: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      hits.push(path);
      const entry = files.get(path);
      if (entry === undefined) return new Response("not found", { status: 404 });
      return "file" in entry ? new Response(Bun.file(entry.file)) : new Response(entry.text);
    },
  });
  return { base: `http://127.0.0.1:${server.port}`, hits, stop: () => server.stop(true) };
}

const kitPath = (version: string, arch: "x64" | "arm64" = "x64") =>
  `/releases/download/v${version}/${kitAssetName(version, arch)}`;
const ARM_TARGET = "aarch64-linux-gnu.2.31";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sproutd-kit-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the manifest", () => {
  test("a directory with a manifest is used as it is, with its version", async () => {
    const dir = makeKit(join(root, "dir-kit"), VERSION);
    const kit = await resolveSproutdKit(dir);
    expect(kit).toMatchObject({ dir, source: "directory", manifest: { version: VERSION } });
  });

  test("a directory without manifest.json is refused before anything runs", async () => {
    const dir = join(root, "no-manifest");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "compile"), FAKE_COMPILE);
    await expect(resolveSproutdKit(dir)).rejects.toThrow(/manifest\.json is missing/);
  });

  test("a manifest that is not JSON names the file", async () => {
    const dir = join(root, "bad-manifest");
    makeKit(dir, VERSION);
    writeFileSync(join(dir, "manifest.json"), "not json");
    await expect(readKitManifest(dir)).rejects.toThrow(/is not JSON/);
  });

  test("a manifest whose version is not a date version is refused", async () => {
    const dir = join(root, "bad-version");
    makeKit(dir, VERSION);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version: "1.2.3" }));
    await expect(readKitManifest(dir)).rejects.toThrow(/date version/);
  });

  test("a later release of the same day is a version (YYYY.MM.DD.N); .0 and leading zeros are not", () => {
    for (const v of ["2026.12.10", "2026.12.10.1", "2026.12.10.12", "2026.12.10.1000"])
      expect(KIT_VERSION.test(v)).toBe(true);
    for (const v of ["2026.12.10.0", "2026.12.10.01", "2026.12.10.x", "2026.12.10.1.2"])
      expect(KIT_VERSION.test(v)).toBe(false);
  });

  test("a release candidate is a version (-rc.K); other pre-release suffixes are not", () => {
    for (const v of ["2026.12.10-rc.1", "2026.12.10.2-rc.12"]) expect(KIT_VERSION.test(v)).toBe(true);
    for (const v of [
      "2026.12.10-rc.0",
      "2026.12.10-rc.01",
      "2026.12.10-rc",
      "2026.12.10-RC.1",
      "2026.12.10-rc.1.2",
      "2026.12.10-beta.1",
    ])
      expect(KIT_VERSION.test(v)).toBe(false);
  });

  test("a spec that is neither a directory nor a version says both", async () => {
    expect(KIT_VERSION.test("2026-12-22")).toBe(false);
    await expect(resolveSproutdKit("2026-12-22")).rejects.toThrow(/not a directory, and not a sproutd version/);
  });
});

describe("a version is downloaded, verified and cached", () => {
  let archivePath: string;
  let checksum: string;
  beforeAll(() => {
    archivePath = packedKit("served", VERSION);
    checksum = sha256(new Uint8Array(readFileSync(archivePath)));
  });

  test("the tarball and its .sha256 are both fetched, then the cache answers alone", async () => {
    const server = serve(
      new Map([
        [kitPath(VERSION), { file: archivePath }],
        [`${kitPath(VERSION)}.sha256`, { text: `${checksum}  ${kitAssetName(VERSION)}\n` }],
      ]),
    );
    try {
      const cacheRoot = join(root, "cache-reuse");
      let downloads = 0;
      const first = await resolveSproutdKit(VERSION, {
        cacheRoot,
        releaseBase: `${server.base}/releases/download`,
        onDownload: () => (downloads += 1),
      });
      expect(downloads).toBe(1);
      expect(first).toMatchObject({
        source: "download",
        manifest: { version: VERSION },
        dir: join(cacheRoot, VERSION),
      });
      expect(existsSync(join(first.dir, "compile"))).toBe(true);
      expect(server.hits).toEqual([kitPath(VERSION), `${kitPath(VERSION)}.sha256`]);

      const second = await resolveSproutdKit(VERSION, {
        cacheRoot,
        releaseBase: `${server.base}/releases/download`,
        onDownload: () => (downloads += 1),
      });
      expect(downloads).toBe(1);
      expect(second).toMatchObject({ source: "cache", dir: first.dir });
      expect(server.hits.length).toBe(2);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("a wrong checksum is refused and nothing is cached", async () => {
    const server = serve(
      new Map([
        [kitPath(VERSION), { file: archivePath }],
        [`${kitPath(VERSION)}.sha256`, { text: `${"f".repeat(64)}  ${kitAssetName(VERSION)}\n` }],
      ]),
    );
    try {
      const cacheRoot = join(root, "cache-bad");
      await expect(
        resolveSproutdKit(VERSION, { cacheRoot, releaseBase: `${server.base}/releases/download` }),
      ).rejects.toThrow(/does not match its \.sha256/);
      expect(existsSync(join(cacheRoot, VERSION))).toBe(false);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("a tarball of another version is refused, not cached under this version", async () => {
    const other = packedKit("other", "2026.12.01");
    const otherChecksum = sha256(new Uint8Array(readFileSync(other)));
    const server = serve(
      new Map([
        [kitPath(VERSION), { file: other }],
        [`${kitPath(VERSION)}.sha256`, { text: otherChecksum }],
      ]),
    );
    try {
      const cacheRoot = join(root, "cache-other");
      await expect(
        resolveSproutdKit(VERSION, { cacheRoot, releaseBase: `${server.base}/releases/download` }),
      ).rejects.toThrow(/says version 2026\.12\.01, not 2026\.12\.22/);
      expect(existsSync(join(cacheRoot, VERSION))).toBe(false);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("a version the release does not have says so", async () => {
    const server = serve(new Map());
    try {
      await expect(
        resolveSproutdKit(VERSION, {
          cacheRoot: join(root, "cache-404"),
          releaseBase: `${server.base}/releases/download`,
        }),
      ).rejects.toThrow(/HTTP 404/);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("the .sha256 is read as sha256sum writes it, or as a bare hex line", () => {
    expect(checksumFrom(`${"a".repeat(64)}  sproutd-kit-2026.12.22.tar.gz\n`)).toBe("a".repeat(64));
    expect(checksumFrom(`${"B".repeat(64)}\n`)).toBe("b".repeat(64));
    expect(() => checksumFrom("not a checksum")).toThrow(/not a SHA-256 line/);
  });

  test("two cold builds share one cache entry and leave no stage behind", async () => {
    const server = serve(
      new Map([
        [kitPath(VERSION), { file: archivePath }],
        [`${kitPath(VERSION)}.sha256`, { text: `${checksum}  ${kitAssetName(VERSION)}\n` }],
      ]),
    );
    try {
      const cacheRoot = join(root, "cache-concurrent");
      const run = () => resolveSproutdKit(VERSION, { cacheRoot, releaseBase: `${server.base}/releases/download` });
      const [a, b] = await Promise.all([run(), run()]);
      expect(a.dir).toBe(join(cacheRoot, VERSION));
      expect(b.dir).toBe(a.dir);
      expect(readFileSync(join(a.dir, "compile"), "utf8")).toBe(FAKE_COMPILE);
      expect(readdirSync(cacheRoot).filter((name) => name.startsWith("."))).toEqual([]);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("a corrupted cache entry is re-downloaded instead of used", async () => {
    const server = serve(
      new Map([
        [kitPath(VERSION), { file: archivePath }],
        [`${kitPath(VERSION)}.sha256`, { text: `${checksum}  ${kitAssetName(VERSION)}\n` }],
      ]),
    );
    try {
      const cacheRoot = join(root, "cache-repair");
      const options = { cacheRoot, releaseBase: `${server.base}/releases/download` };
      const first = await resolveSproutdKit(VERSION, options);
      writeFileSync(join(first.dir, "compile"), "tampered\n");
      const second = await resolveSproutdKit(VERSION, options);
      expect(second.source).toBe("download");
      expect(second.dir).toBe(first.dir);
      expect(readFileSync(join(second.dir, "compile"), "utf8")).toBe(FAKE_COMPILE);
      expect(server.hits.length).toBe(4);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("the kit's refusal lines are read one per JSON line, and progress is not a refusal", () => {
    const stderr = [
      "compiling the app",
      JSON.stringify({ field: "hyperdrive", reason: "no engine" }),
      "{ this line is not JSON",
      JSON.stringify({ field: "workflow" }),
      JSON.stringify({ field: "tls", reason: "put a proxy in front" }),
    ].join("\n");
    expect(parseKitRefusals(stderr)).toEqual([
      { field: "hyperdrive", reason: "no engine" },
      { field: "tls", reason: "put a proxy in front" },
    ]);
  });

  test("only the kit's compat line is kept from a successful compile's stderr", () => {
    const stderr = [
      "compiling",
      "compat: 2026-11-17 is Cloudflare's date: the build uses 2026-11-22",
      "(module unchanged)",
    ].join("\n");
    expect(kitCompatNotes(stderr)).toEqual(["compat: 2026-11-17 is Cloudflare's date: the build uses 2026-11-22"]);
  });
});

describe("whether the kit still has to fetch its Zig", () => {
  const host = `${arch() === "arm64" ? "aarch64" : "x86_64"}-${platform() === "darwin" ? "macos" : "linux"}`;
  test("only when no extracted Zig, no archive of it and no seed is there, and SPROUTD_ZIG is not set", () => {
    const saved = process.env.SPROUTBOAT_TOOLCHAIN_CACHE;
    process.env.SPROUTBOAT_TOOLCHAIN_CACHE = join(root, "zig-cache");
    const home = join(root, "zig-home");
    try {
      expect(needsZigDownload("2026.12.30", {}, home)).toBe(true);
      mkdirSync(join(kitCompileCache("2026.12.30"), "digest"), { recursive: true });
      expect(needsZigDownload("2026.12.30", {}, home)).toBe(true);
      const folder = join(kitCompileCache("2026.12.30"), `zig-${host}-0.16.0`);
      mkdirSync(folder, { recursive: true });
      expect(needsZigDownload("2026.12.30", {}, home)).toBe(true);
      mkdirSync(`${folder}.stage`, { recursive: true });
      writeFileSync(join(`${folder}.stage`, ".complete"), "");
      expect(needsZigDownload("2026.12.30", {}, home)).toBe(true);
      writeFileSync(join(folder, ".complete"), "");
      expect(needsZigDownload("2026.12.30", {}, home)).toBe(false);
      expect(needsZigDownload("2026.12.31", {}, home)).toBe(true);
      expect(needsZigDownload("2026.12.31", { SPROUTD_ZIG: "/opt/zig/zig" }, home)).toBe(false);
      mkdirSync(join(kitCompileCache("2026.12.31"), "archives"), { recursive: true });
      writeFileSync(join(kitCompileCache("2026.12.31"), "archives", `zig-${host}-0.16.0.tar.xz`), "");
      expect(needsZigDownload("2026.12.31", {}, home)).toBe(false);
      expect(needsZigDownload("2027.01.01", {}, home)).toBe(true);
      mkdirSync(join(home, ".cache/sproutboat"), { recursive: true });
      writeFileSync(join(home, ".cache/sproutboat", `zig-archive-0.16.0-${host}.tar.xz`), "");
      expect(needsZigDownload("2027.01.01", {}, home)).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.SPROUTBOAT_TOOLCHAIN_CACHE;
      else process.env.SPROUTBOAT_TOOLCHAIN_CACHE = saved;
    }
  });
});

describe("the kit entry", () => {
  test("is run with --wrangler, --out and --cache, and its files are read back", async () => {
    const dir = makeKit(join(root, "run-kit"), VERSION);
    const kit = await resolveSproutdKit(dir);
    const project = join(root, "run-app");
    mkdirSync(project, { recursive: true });
    const wrangler = join(project, "wrangler.jsonc");
    writeFileSync(
      wrangler,
      JSON.stringify({ name: "run-app", main: "src/index.js", compatibility_date: "2026-11-18" }),
    );
    const out = join(root, "run-out");
    const cache = join(root, "run-cache");
    const result = runKitCompile(kit, { wrangler, out, cache, bun: process.execPath });
    expect(result.code).toBe(0);
    expect(existsSync(join(out, "module.so"))).toBe(true);
    // SAFETY: the fake compile wrote this file itself, from its own argv.
    const seen: string[] = JSON.parse(readFileSync(join(cache, "argv.json"), "utf8"));
    expect(seen).toEqual(["--wrangler", wrangler, "--out", out, "--cache", cache]);
  }, 30_000);

  test("starts Bun in the kit's folder, not in the project's", async () => {
    const kit = await resolveSproutdKit(makeKit(join(root, "cwd-kit"), VERSION));
    const project = join(root, "cwd-app");
    mkdirSync(project, { recursive: true });
    const wrangler = join(project, "wrangler.jsonc");
    writeFileSync(
      wrangler,
      JSON.stringify({ name: "cwd-app", main: "src/index.js", compatibility_date: "2026-11-18" }),
    );
    writeFileSync(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(project, "preload.ts"), 'throw new Error("the project preload ran");\n');
    symlinkSync(process.execPath, join(project, "bun"));
    const before = process.cwd();
    process.chdir(project);
    try {
      const result = runKitCompile(kit, { wrangler, out: "out", cache: "cache", bun: process.execPath });
      expect(result.code, result.stderr).toBe(0);
      expect(existsSync(join(project, "out/module.so"))).toBe(true);
      // A relative path to the Bun still means the folder the command was started in.
      const linked = runKitCompile(kit, { wrangler, out: "out", cache: "cache", bun: "./bun" });
      expect(linked.code, linked.stderr).toBe(0);
    } finally {
      process.chdir(before);
    }
  }, 30_000);
});

type Run = { code: number; stdout: string; stderr: string };

const toolchainCache = () => join(root, "toolchain-cache");

async function cli(args: string[], extra: Record<string, string> = {}): Promise<Run> {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: root,
    env: {
      ...process.env,
      NO_COLOR: "1",
      SPROUTBOAT_NO_UPDATE_CHECK: "1",
      SPROUTBOAT_TOOLCHAIN_CACHE: toolchainCache(),
      SPROUTBOAT_SPROUTD: "",
      SPROUTBOAT_GENERATION: "",
      SPROUTBOAT_SPROUTD_KIT: "",
      ...extra,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

function app(name: string): string {
  const dir = join(root, `app-${name}`);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name,
      main: "src/index.js",
      compatibility_date: "2026-11-18",
      vars: { GREETING: "hi" },
    }),
  );
  writeFileSync(join(dir, "src", "index.js"), "export default { fetch: () => new Response('hi') };\n");
  return dir;
}

function appWithSource(name: string, source: string): string {
  const dir = app(name);
  writeFileSync(join(dir, "src", "index.js"), source);
  return dir;
}

describe("sproutboat build --target sproutd --kit", () => {
  let kitDir: string;
  beforeAll(() => {
    kitDir = makeKit(join(root, "cli-kit"), VERSION);
  });

  test("writes the folder serve reads and prints the same summary as the checkout path", async () => {
    const out = join(root, "out-dir-kit");
    const r = await cli(["build", app("demo-app"), "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(readFileSync(join(out, "module.so"), "utf8")).toContain("demo-app");
    expect(existsSync(join(out, "wrangler.jsonc"))).toBe(true);
    const info = JSON.parse(readFileSync(join(out, "build.json"), "utf8"));
    expect(info).toMatchObject({ schema: 1, name: "demo-app", vars: { env: ["GREETING"] } });
    expect(r.stdout).toContain("✓ built            demo-app for sproutd");
    expect(r.stdout).toMatch(/✓ compiled\s+(<0\.1 s|\d+\.\d s)/);
    expect(r.stdout).toContain("  run it: sproutd serve");
    expect(r.stdout).not.toContain("with the 2026.12.22 kit");
    expect(r.stdout).not.toContain("455 MB");
    expect(r.stdout).not.toContain("can take a few minutes");
    expect(r.stdout).not.toContain("GREETING");
    expect(existsSync(join(toolchainCache(), "sproutd-kit", `compile-${VERSION}`, "argv.json"))).toBe(true);

    const verbose = await cli([
      "build",
      app("demo-app"),
      "--target",
      "sproutd",
      "--kit",
      kitDir,
      "--out",
      out,
      "--verbose",
    ]);
    expect(verbose.code, verbose.stderr + verbose.stdout).toBe(0);
    expect(verbose.stdout).toContain("target    sproutd (kit 2026.12.22)");
    expect(verbose.stdout).toContain("vars      GREETING: read from wrangler.jsonc");
    expect(verbose.stdout).toContain("inputs unchanged");
  }, 60_000);

  test("never writes into the assets folder: the default dist, an --out in it and a symlink to it are refused", async () => {
    const dir = app("assets-dist-app");
    const config = JSON.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
    writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify({ ...config, assets: { directory: "dist" } }));
    mkdirSync(join(dir, "dist", "sub"), { recursive: true });
    writeFileSync(join(dir, "dist", "index.html"), "hi\n");
    const build = (...more: string[]) => cli(["build", dir, "--target", "sproutd", "--kit", kitDir, ...more]);

    const byDefault = await build();
    expect(byDefault.code, byDefault.stderr + byDefault.stdout).toBe(1);
    expect(byDefault.stderr).toContain('the default --out, dist, is in assets.directory "dist"');
    const inside = await build("--out", join(dir, "dist", "sub"));
    expect(inside.code).toBe(1);
    expect(inside.stderr).toContain('is in assets.directory "dist"');
    symlinkSync(join(dir, "dist"), join(dir, "linked"));
    const linked = await build("--out", join(dir, "linked", "out"));
    expect(linked.code).toBe(1);
    expect(readdirSync(join(dir, "dist")).sort()).toEqual(["index.html", "sub"]);
    expect(readdirSync(join(dir, "dist", "sub"))).toEqual([]);

    const outside = await build("--out", join(dir, ".sproutboat", "sproutd"));
    expect(outside.code, outside.stderr + outside.stdout).toBe(0);
    expect(existsSync(join(dir, ".sproutboat", "sproutd", "module.so"))).toBe(true);
    expect(readdirSync(join(dir, "dist")).sort()).toEqual(["index.html", "sub"]);
  }, 60_000);

  test("reuses the module when nothing changed, and compiles when the kit or the wrangler file changes", async () => {
    const dir = app("reuse-app");
    const out = join(root, "out-reuse");
    const first = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(first.code, first.stderr + first.stdout).toBe(0);
    const compiled = join(toolchainCache(), "sproutd-kit", `compile-${VERSION}`, "argv.json");
    expect(existsSync(compiled)).toBe(true);

    // Wiping the kit's own cache entry makes a compile visible: a reuse must not write it back.
    rmSync(compiled, { force: true });
    const second = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(second.code, second.stderr + second.stdout).toBe(0);
    expect(second.stdout).toContain("inputs unchanged");
    expect(existsSync(compiled)).toBe(false);

    // A rebuilt kit of the same version is a new compiler, so it compiles.
    writeFileSync(join(kitDir, "compile"), `${FAKE_COMPILE}\n`);
    const rebuilt = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(rebuilt.code, rebuilt.stderr + rebuilt.stdout).toBe(0);
    expect(existsSync(compiled)).toBe(true);
    writeFileSync(join(kitDir, "compile"), FAKE_COMPILE);

    // The kit reads the wrangler file itself: a change there is an input even when the source is the same.
    rmSync(compiled, { force: true });
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({ name: "reuse-app", main: "src/index.js", compatibility_date: "2026-11-18", vars: { A: "b" } }),
    );
    const third = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(third.code, third.stderr + third.stdout).toBe(0);
    expect(existsSync(compiled)).toBe(true);
  }, 120_000);

  test("a changed SPROUTD_TARGET is a new input, a changed SPROUTD_LINK_JOBS is not (review 183)", async () => {
    const dir = app("target-app");
    const out = join(root, "out-target");
    const compiled = join(toolchainCache(), "sproutd-kit", `compile-${VERSION}`, "argv.json");
    const target = { SPROUTD_TARGET: "aarch64-linux-gnu.2.31" };
    const first = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out], target);
    expect(first.code, first.stderr + first.stdout).toBe(0);

    rmSync(compiled, { force: true });
    const same = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out], target);
    expect(same.code, same.stderr + same.stdout).toBe(0);
    expect(same.stdout).toContain("inputs unchanged");
    expect(existsSync(compiled)).toBe(false);

    // The link target of every app changes with it, so the module does too.
    const other = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out], {
      SPROUTD_TARGET: "x86_64-linux-gnu.2.31",
    });
    expect(other.code, other.stderr + other.stdout).toBe(0);
    expect(existsSync(compiled)).toBe(true);

    rmSync(compiled, { force: true });
    const jobs = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out], {
      SPROUTD_TARGET: "x86_64-linux-gnu.2.31",
      SPROUTD_LINK_JOBS: "3",
    });
    expect(jobs.code, jobs.stderr + jobs.stdout).toBe(0);
    expect(jobs.stdout).toContain("inputs unchanged");
    expect(existsSync(compiled)).toBe(false);
  }, 120_000);

  test("the kit's Bun is in the digest (review 183)", async () => {
    const dir = app("bun-app");
    const out = join(root, "out-bun");
    const compiled = join(toolchainCache(), "sproutd-kit", `compile-${VERSION}`, "argv.json");
    const bin = join(root, "bin-fake-bun");
    mkdirSync(bin, { recursive: true });
    const wrapper = join(bin, "bun");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi\nexec "${process.execPath}" "$@"\n`,
    );
    chmodSync(wrapper, 0o755);

    const first = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out, "--verbose"], {
      SPROUTBOAT_KIT_BUN: wrapper,
    });
    expect(first.code, first.stderr + first.stdout).toBe(0);
    expect(first.stdout).toContain(`kit Bun   9.9.9 (env: ${wrapper})`);

    // The same project on the real Bun is a different compiler: it must not reuse the module.
    rmSync(compiled, { force: true });
    const second = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(second.code, second.stderr + second.stdout).toBe(0);
    expect(existsSync(compiled)).toBe(true);
  }, 120_000);

  test("an emit the CLI's Cloud build rejects does not stop the kit, and writes no .sproutboat (review 183)", async () => {
    const dir = app("missing-assets-app");
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "missing-assets-app",
        main: "src/index.js",
        compatibility_date: "2026-11-18",
        assets: { directory: "./public" },
      }),
    );
    const out = join(root, "out-missing-assets");
    const compiled = join(toolchainCache(), "sproutd-kit", `compile-${VERSION}`, "argv.json");
    rmSync(compiled, { force: true });
    // The kit has no assets to bake, so it compiles; the CLI's own emit would refuse the missing directory and exit 1.
    const r = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(existsSync(compiled)).toBe(true);
    expect(existsSync(join(out, "module.so"))).toBe(true);
    expect(existsSync(join(dir, ".sproutboat"))).toBe(false);
  }, 60_000);

  test("the kit path refuses a Node API in the bundled handler, as the checkout path does", async () => {
    const dir = appWithSource(
      "node-api-app",
      'export default { fetch: async () => { const m = globalThis.require("node:fs"); return new Response(String(m)); } };\n',
    );
    const out = join(root, "out-node-api");
    const r = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("CommonJS require is not supported");
    expect(existsSync(join(out, "module.so"))).toBe(false);
  }, 60_000);

  test("the kit path runs the legacy-env scan, as the checkout path does", async () => {
    const dir = appWithSource("legacy-app", "export default { fetch() { return new Response(env.GREETING); } };\n");
    const out = join(root, "out-legacy");
    const r = await cli(["build", dir, "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(r.stderr).toContain("reads `env` as a global");
  }, 60_000);

  test("the kit's compatibility-date note reaches the user on success", async () => {
    const r = await cli(["build", app("compat-app"), "--target", "sproutd", "--kit", kitDir]);
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("compat    2026-11-17 is Cloudflare's date");
    expect(r.stdout).toMatch(/✓ compiled\s+(<0\.1 s|\d+\.\d s)/);
  }, 60_000);

  test("SPROUTBOAT_SPROUTD_KIT is the same flag", async () => {
    const out = join(root, "out-env-kit");
    const r = await cli(["build", app("env-app"), "--target", "sproutd", "--out", out], {
      SPROUTBOAT_SPROUTD_KIT: kitDir,
    });
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(existsSync(join(out, "module.so"))).toBe(true);
  }, 60_000);

  test("a refusal exits 2, one line per refusal with its field, and writes nothing", async () => {
    const out = join(root, "out-refused");
    const one = await cli(["build", app("refused-app"), "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(one.code).toBe(2);
    expect(one.stderr).toContain("✗ hyperdrive: sproutd has no Hyperdrive engine");
    expect(existsSync(join(out, "module.so"))).toBe(false);

    const two = await cli(["build", app("two-refusals"), "--target", "sproutd", "--kit", kitDir, "--out", out]);
    expect(two.code).toBe(2);
    expect(two.stderr).toContain("✗ workflow: sproutd has no Workflows");
    expect(two.stderr).toContain("✗ tls: sproutd has no TLS");
    expect(two.stderr).not.toContain("progress line");
  }, 60_000);

  test("a crash is a failure, not a refusal, and shows the last lines", async () => {
    const r = await cli(["build", app("broken-app"), "--target", "sproutd", "--kit", kitDir]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("the kit's compile failed (exit 1)");
    expect(r.stderr).toContain("the compiler crashed");
  }, 60_000);

  test("--kit and --sproutd with --generation are refused together", async () => {
    const r = await cli([
      "build",
      app("both-app"),
      "--target",
      "sproutd",
      "--kit",
      kitDir,
      "--sproutd",
      "/nowhere",
      "--generation",
      "/nowhere",
    ]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("one path, not two");
  }, 60_000);

  test("with no compile path the error puts --kit <version> first", async () => {
    const r = await cli(["build", app("nothing-app"), "--target", "sproutd"]);
    expect(r.code).toBe(1);
    expect(r.stderr.indexOf("--kit <version>")).toBeGreaterThan(-1);
    expect(r.stderr.indexOf("--kit <version>")).toBeLessThan(r.stderr.indexOf("--sproutd"));
  }, 60_000);

  test("--kit without --target sproutd belongs to the sproutd build", async () => {
    const r = await cli(["build", app("no-target-app"), "--kit", kitDir]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("belong to --target sproutd");
  }, 60_000);

  test("a kit that is not a kit is refused before any project work", async () => {
    const dir = join(root, "not-a-kit");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), "{}");
    const r = await cli(["build", app("not-a-kit-app"), "--target", "sproutd", "--kit", dir]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("date version");
  }, 60_000);
});

describe("arm64: the kit of the architecture asked for", () => {
  test("--arch takes x64 and arm64 in the spellings --target takes; a box's uname -m maps the same way", () => {
    for (const name of ["x64", "x86_64", "amd64", "linux-x64", "linux-x86_64", "X64"])
      expect(parseSproutdArch(name)).toBe("x64");
    for (const name of ["arm64", "aarch64", "linux-arm64", "linux-aarch64"])
      expect(parseSproutdArch(name)).toBe("arm64");
    for (const name of ["armv7l", "riscv64", "host", ""]) expect(parseSproutdArch(name)).toBeUndefined();
    expect(boxArch("Linux x86_64")).toBe("x64");
    expect(boxArch("Linux amd64")).toBe("x64");
    expect(boxArch("Linux aarch64")).toBe("arm64");
    expect(boxArch("Linux arm64")).toBe("arm64");
    expect(boxArch("Linux armv7l")).toBeUndefined();
    expect(boxArch("Darwin arm64")).toBeUndefined();
  });

  test("the asset names are the release's: x86-64 keeps its name, arm64 adds -linux-arm64", () => {
    expect(kitAssetName("2026.12.23")).toBe("sproutd-kit-2026.12.23.tar.gz");
    expect(kitAssetName("2026.12.23", "arm64")).toBe("sproutd-kit-2026.12.23-linux-arm64.tar.gz");
    expect(kitAssetName("2026.12.23-rc.1", "arm64")).toBe("sproutd-kit-2026.12.23-rc.1-linux-arm64.tar.gz");
  });

  test("the manifest's target says the architecture; none is x86-64, an unknown one is neither", () => {
    expect(kitArch({})).toBe("x64");
    expect(kitArch({ target: "x86_64-linux-gnu.2.31" })).toBe("x64");
    expect(kitArch({ target: ARM_TARGET })).toBe("arm64");
    expect(kitArch({ target: "riscv64-linux-gnu" })).toBeUndefined();
  });

  test("releases before 2026.12.18 have no arm64 kit; 2026.12.18, its rc and later ones do", () => {
    for (const v of ["2026.12.14", "2026.12.10.2", "2026.12.17-rc.1"])
      expect(arm64Missing(v)).toContain("arm64 builds start with sproutd 2026.12.18");
    for (const v of ["2026.12.18", "2026.12.18-rc.1", "2026.12.23", "2027.01.05.1"])
      expect(arm64Missing(v)).toBeUndefined();
  });

  test("an arm64 kit is downloaded under its own name and cached apart from the x86-64 kit of the same version", async () => {
    const x64 = packedKit("both-x64", VERSION);
    const arm = packedKit("both-arm", VERSION, ARM_TARGET);
    const sum = (file: string) => sha256(new Uint8Array(readFileSync(file)));
    const server = serve(
      new Map([
        [kitPath(VERSION), { file: x64 }],
        [`${kitPath(VERSION)}.sha256`, { text: sum(x64) }],
        [kitPath(VERSION, "arm64"), { file: arm }],
        [`${kitPath(VERSION, "arm64")}.sha256`, { text: sum(arm) }],
      ]),
    );
    try {
      const options = { cacheRoot: join(root, "cache-both"), releaseBase: `${server.base}/releases/download` };
      const a = await resolveSproutdKit(VERSION, { ...options, arch: "arm64" });
      expect(a).toMatchObject({
        arch: "arm64",
        source: "download",
        dir: join(options.cacheRoot, `${VERSION}-linux-arm64`),
      });
      expect(server.hits).toEqual([kitPath(VERSION, "arm64"), `${kitPath(VERSION, "arm64")}.sha256`]);
      const x = await resolveSproutdKit(VERSION, options);
      expect(x).toMatchObject({ arch: "x64", source: "download", dir: join(options.cacheRoot, VERSION) });
      expect((await resolveSproutdKit(VERSION, { ...options, arch: "arm64" })).source).toBe("cache");
      expect((await resolveSproutdKit(VERSION, { ...options, arch: "x64" })).source).toBe("cache");
      expect(server.hits).toHaveLength(4);
      expect(kitCompileCache(VERSION, "arm64")).not.toBe(kitCompileCache(VERSION, "x64"));
      expect(kitCompileCache(VERSION, "x64")).toBe(kitCompileCache(VERSION));
    } finally {
      server.stop();
    }
  }, 30_000);

  test("an x86-64 kit served under the arm64 name is refused, not cached as arm64", async () => {
    const x64 = packedKit("wrong-arch", VERSION);
    const server = serve(
      new Map([
        [kitPath(VERSION, "arm64"), { file: x64 }],
        [`${kitPath(VERSION, "arm64")}.sha256`, { text: sha256(new Uint8Array(readFileSync(x64))) }],
      ]),
    );
    try {
      const cacheRoot = join(root, "cache-wrong-arch");
      await expect(
        resolveSproutdKit(VERSION, { cacheRoot, releaseBase: `${server.base}/releases/download`, arch: "arm64" }),
      ).rejects.toThrow(/links for x86_64, not Linux arm64; nothing was cached/);
      expect(readdirSync(cacheRoot)).toEqual([]);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("an old release is refused for arm64 before any download, and a 404 on the arm64 kit says the same", async () => {
    const server = serve(new Map());
    try {
      const options = { cacheRoot: join(root, "cache-old"), releaseBase: `${server.base}/releases/download` };
      await expect(resolveSproutdKit("2026.12.14", { ...options, arch: "arm64" })).rejects.toThrow(
        "sproutd 2026.12.14 has no Linux arm64 build (no sproutd-kit-2026.12.14-linux-arm64.tar.gz in the release): arm64 builds start with sproutd 2026.12.18",
      );
      expect(server.hits).toEqual([]);
      await expect(resolveSproutdKit(VERSION, { ...options, arch: "arm64" })).rejects.toThrow(
        `sproutd ${VERSION} has no Linux arm64 build`,
      );
      // x86-64 keeps the plain HTTP answer.
      await expect(resolveSproutdKit(VERSION, options)).rejects.toThrow(/HTTP 404/);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("a kit directory is its own architecture; asked for another, it is refused", async () => {
    const x64 = makeKit(join(root, "dir-x64"), VERSION);
    const arm = makeKit(join(root, "dir-arm"), VERSION, ARM_TARGET);
    expect((await resolveSproutdKit(x64)).arch).toBe("x64");
    expect((await resolveSproutdKit(arm)).arch).toBe("arm64");
    expect((await resolveSproutdKit(arm, { arch: "arm64" })).arch).toBe("arm64");
    await expect(resolveSproutdKit(x64, { arch: "arm64" })).rejects.toThrow(
      "is a compile kit for Linux x86-64 (no target: x86-64), and this build is for Linux arm64",
    );
    await expect(resolveSproutdKit(arm, { arch: "x64" })).rejects.toThrow(
      `is a compile kit for Linux arm64 (${ARM_TARGET}), and this build is for Linux x86-64`,
    );
    const riscv = makeKit(join(root, "dir-riscv"), VERSION, "riscv64-linux-gnu");
    await expect(resolveSproutdKit(riscv)).rejects.toThrow("sproutd runs on Linux x86-64 and arm64 only");
  });

  test("a module.so for another machine is caught by its ELF header; text is left to the daemon", async () => {
    const dir = join(root, "elf-check");
    mkdirSync(dir, { recursive: true });
    const head = new Uint8Array(64);
    head.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
    head[18] = 0xb7;
    writeFileSync(join(dir, "module.so"), head);
    expect(await moduleArchRefusal(dir, "arm64")).toBeUndefined();
    expect(await moduleArchRefusal(dir, "x64")).toBe(
      "the kit wrote a module.so for Linux arm64, and this build is for Linux x86-64",
    );
    writeFileSync(join(dir, "module.so"), "module for a test\n");
    expect(await moduleArchRefusal(dir, "x64")).toBeUndefined();
    expect(await moduleArchRefusal(join(root, "no-such-dir"), "x64")).toBeUndefined();
  });

  test("build --target sproutd --arch arm64 compiles with the arm64 kit, into its own compile cache", async () => {
    const arm = makeKit(join(root, "cli-arm-kit"), VERSION, ARM_TARGET);
    const out = join(root, "out-arm");
    const r = await cli([
      "build",
      app("arm-app"),
      "--target",
      "sproutd",
      "--arch",
      "arm64",
      "--kit",
      arm,
      "--out",
      out,
      "--verbose",
    ]);
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("target    sproutd (kit 2026.12.22, Linux arm64)");
    expect(existsSync(join(toolchainCache(), "sproutd-kit", `compile-${VERSION}-linux-arm64`, "argv.json"))).toBe(true);
    // Without --arch a kit directory is built for what it is.
    const own = await cli(["build", app("arm-app"), "--target", "sproutd", "--kit", arm, "--out", out]);
    expect(own.code, own.stderr + own.stdout).toBe(0);
  }, 60_000);

  test("--arch arm64 with an x86-64 kit, an unknown --arch, and --arch without --target sproutd are refused", async () => {
    const x64 = makeKit(join(root, "cli-x64-kit"), VERSION);
    const mixed = await cli(["build", app("mixed-app"), "--target", "sproutd", "--arch", "arm64", "--kit", x64]);
    expect(mixed.code).toBe(1);
    expect(mixed.stderr).toContain("and this build is for Linux arm64");
    const unknown = await cli([
      "build",
      app("unknown-arch-app"),
      "--target",
      "sproutd",
      "--arch",
      "armv7",
      "--kit",
      x64,
    ]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('unknown --arch "armv7"');
    const stray = await cli(["build", app("stray-arch-app"), "--arch", "arm64"]);
    expect(stray.code).toBe(2);
    expect(stray.stderr).toContain("belong to --target sproutd");
  }, 60_000);

  test("a kit that writes a module for another machine fails the build", async () => {
    const arm = makeKit(join(root, "cli-lying-kit"), VERSION, ARM_TARGET);
    const r = await cli([
      "build",
      app("x86-elf-app"),
      "--target",
      "sproutd",
      "--kit",
      arm,
      "--out",
      join(root, "out-lying"),
    ]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("the kit wrote a module.so for Linux x86-64, and this build is for Linux arm64");
  }, 60_000);
});

describe("the kit runs on the Bun its generation was built with", () => {
  test("a bun on PATH of another version is passed over, and an abi refusal under SPROUTBOAT_KIT_BUN says which Bun ran", async () => {
    const bin = join(root, "bin-other-bun");
    mkdirSync(bin, { recursive: true });
    const other = join(bin, "bun");
    writeFileSync(other, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.0.1; exit 0; fi\nexit 9\n`);
    chmodSync(other, 0o755);
    const kit = makeKit(join(root, "bun-choice-kit"), VERSION);
    // A bun 0.0.1 first on PATH: the CLI's own Bun (the generation's) runs the kit instead, and the build works.
    const r = await cli(
      [
        "build",
        app("bun-choice-app"),
        "--target",
        "sproutd",
        "--kit",
        kit,
        "--out",
        join(root, "out-bun-choice"),
        "--verbose",
      ],
      {
        PATH: `${bin}:${process.env.PATH}`,
      },
    );
    expect(r.code, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain(`kit Bun   ${Bun.version} (runtime: ${process.execPath})`);
    const nine = join(bin, "bun-9.9.9");
    writeFileSync(
      nine,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi\nexec "${process.execPath}" "$@"\n`,
    );
    chmodSync(nine, 0o755);
    const abi = await cli(
      ["build", app("abi-app"), "--target", "sproutd", "--kit", kit, "--out", join(root, "out-abi")],
      {
        SPROUTBOAT_KIT_BUN: nine,
      },
    );
    expect(abi.code).toBe(2);
    expect(abi.stderr).toContain(
      `the kit's generation was built with Bun ${Bun.version}, and this compile ran Bun 9.9.9 (SPROUTBOAT_KIT_BUN)`,
    );
  }, 120_000);
});
