/**
 * The sproutd compile kit (`--kit`): a directory the user has, or a date version the CLI downloads from the release,
 * checks against its `.sha256` and unpacks into the toolchain cache. The kit compiles; this only finds, verifies and runs
 * it, so `build --target sproutd` needs no sproutd checkout. Contract: architecture-review 146 section 3.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { arch, homedir, platform } from "node:os";
import { join, resolve } from "node:path";
import { describeBinary } from "./binary-kind";
import { isBoolean, isString, jsonObject, parseJsonValue } from "./json";
import type { SproutdBuildInfo } from "./sproutd-layout";

/** Where the release assets live: `v<version>/sproutd-kit-<version>[-linux-arm64].tar.gz` and its `.sha256` beside it. */
export const KIT_RELEASE_BASE = "https://github.com/sproutboat/sproutd/releases/download";

/** The Linux architecture a sproutd module is built for. x64 is the default: every release has it. */
export type SproutdArch = "x64" | "arm64";
export const DEFAULT_SPROUTD_ARCH: SproutdArch = "x64";

/** The first sproutd release with arm64 builds (and so an arm64 kit). */
export const ARM64_SINCE = "2026.12.18";

const ARCH_NAMES: ReadonlyMap<string, SproutdArch> = new Map([
  ["x64", "x64"],
  ["x86_64", "x64"],
  ["x86-64", "x64"],
  ["amd64", "x64"],
  ["arm64", "arm64"],
  ["aarch64", "arm64"],
]);

/** `--arch`: `x64` or `arm64`, with the spellings `build --target` takes (`linux-x64`, `x86_64`, `amd64`, `aarch64` and so on). */
export function parseSproutdArch(value: string | undefined): SproutdArch | undefined {
  if (value === undefined) return undefined;
  return ARCH_NAMES.get(
    value
      .trim()
      .toLowerCase()
      .replace(/^linux-/, ""),
  );
}

/** `Linux x86-64` or `Linux arm64`: an architecture as `describeBinary` spells it. */
export const archLabel = (arch: SproutdArch): string => (arch === "arm64" ? "Linux arm64" : "Linux x86-64");

/** The architecture of a box from its `uname -s` and `uname -m` (`Linux aarch64`), or undefined when sproutd has no build for it. */
export function boxArch(system: string): SproutdArch | undefined {
  const match = /^Linux (\S+)$/.exec(system.trim());
  return match === null ? undefined : ARCH_NAMES.get(match[1]!.toLowerCase());
}

/**
 * The kit tarball for a target: `sproutd-kit-<version>.tar.gz` for x86-64 (the name every release has used) and
 * `sproutd-kit-<version>-linux-arm64.tar.gz` for arm64. Either runs on every host: it fetches the pinned Zig itself, on first use.
 */
export const kitAssetName = (version: string, arch: SproutdArch = DEFAULT_SPROUTD_ARCH): string =>
  `sproutd-kit-${version}${arch === "arm64" ? "-linux-arm64" : ""}.tar.gz`;

/** A kit's cache name: the version for x86-64 (as before arm64, so existing caches still hit), `<version>-linux-arm64` for arm64. */
const kitKey = (version: string, arch: SproutdArch): string => (arch === "arm64" ? `${version}-linux-arm64` : version);

/** The date of a release version, without its `.N` and `-rc.K`: what decides whether it has arm64 builds. */
const releaseDate = (version: string): string => version.slice(0, 10);

/** Why a release has no arm64 kit, or undefined when it has one. Every release before 2026.12.18 is x86-64 only. */
export function arm64Missing(version: string): string | undefined {
  if (releaseDate(version) >= ARM64_SINCE) return undefined;
  return noArm64(version);
}

const noArm64 = (version: string): string =>
  `sproutd ${version} has no Linux arm64 build (no ${kitAssetName(version, "arm64")} in the release): arm64 builds start with sproutd ${ARM64_SINCE}. Use --kit ${ARM64_SINCE} or later, or build for x64`;

/**
 * The architecture a kit's modules are linked for, from its manifest's `target` (a Zig triple such as `aarch64-linux-gnu.2.31`).
 * A kit from before the arm64 build has no target: x86-64. Undefined is a target this CLI does not know.
 */
export function kitArch(manifest: Pick<SproutdKitManifest, "target">): SproutdArch | undefined {
  if (manifest.target === undefined) return "x64";
  const cpu = manifest.target.split("-")[0]!;
  return cpu === "x86_64" ? "x64" : cpu === "aarch64" ? "arm64" : undefined;
}

/** Release versions are dates, as sproutd's own versions are: the UTC date a release ships, YYYY.MM.DD, plus .N for a later release that day, plus -rc.K for a release candidate. */
export const KIT_VERSION = /^\d{4}\.\d{2}\.\d{2}(\.[1-9]\d*)?(-rc\.[1-9]\d*)?$/;

export type SproutdKitManifest = {
  version: string;
  abi?: string;
  /** The Zig target the kit links for (`x86_64-linux-gnu.2.31`, `aarch64-linux-gnu.2.31`); a kit from before arm64 has none. */
  target?: string;
  /** sha256 per file, as the release manifest lists them. Checked on use so a corrupted cache entry repairs itself. */
  files?: Record<string, string>;
};

export type SproutdKit = {
  /** The kit root: `manifest.json` and `compile` live here. */
  dir: string;
  manifest: SproutdKitManifest;
  /** The architecture the kit's modules are linked for, from its manifest. */
  arch: SproutdArch;
  /** `directory`: given as it is; `cache`: already unpacked; `download`: fetched in this run. */
  source: "directory" | "cache" | "download";
};

export type ResolveKitOptions = {
  /**
   * The architecture the module is for. A version downloads that architecture's kit (x64 when unset); a directory must be a kit
   * for it (unset, the directory's own architecture is used).
   */
  arch?: SproutdArch;
  /** The cache root to use instead of the CLI's (tests). */
  cacheRoot?: string;
  /** The release base URL to use instead of GitHub's (tests). */
  releaseBase?: string;
  /** One line per step worth showing, such as the download of a version the cache does not hold. */
  log?: (line: string) => void;
  /** Called once, just before the kit itself is downloaded (a cache hit or a directory never calls it). */
  onDownload?: () => void;
};

/** Same base Zig, SQLite and BearSSL use, so one `rm -rf ~/.cache/sproutboat` clears every kit too. */
export function kitCacheRoot(): string {
  return resolve(process.env.SPROUTBOAT_TOOLCHAIN_CACHE ?? resolve(homedir(), ".cache/sproutboat"), "sproutd-kit");
}

/**
 * The kit's own cache, one per version and architecture: the Zig download and the compile units are reused across apps and
 * builds, and an x86-64 and an arm64 build never share compile units.
 */
export function kitCompileCache(version: string, arch: SproutdArch = DEFAULT_SPROUTD_ARCH): string {
  return resolve(kitCacheRoot(), `compile-${kitKey(version, arch)}`);
}

const hostZigPlatform = (): string =>
  `${arch() === "arm64" ? "aarch64" : "x86_64"}-${platform() === "darwin" ? "macos" : "linux"}`;

/**
 * What to say when the kit's compile failed and its Zig was still not there afterwards: the kit fetches Zig itself and its own
 * error is a bare fetch failure. The archive it seeds from is the one the CLI's standalone build keeps in the same cache.
 */
export function kitZigHint(
  version: string,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  arch: SproutdArch = DEFAULT_SPROUTD_ARCH,
): string | undefined {
  if (!needsZigDownload(version, env, home, arch)) return undefined;
  const host = hostZigPlatform();
  return [
    "Zig (about 55 MB to download) is not in the cache and the kit could not fetch it: retry with a network connection,",
    `put zig-${host}-0.16.0.tar.xz at ~/.cache/sproutboat/zig-archive-0.16.0-${host}.tar.xz, or set SPROUTD_ZIG to a Zig 0.16.0 binary`,
  ].join(" ");
}

/**
 * Whether the kit will download its Zig (about 455 MB) on this compile, by the kit's own rules (build/deps.ts in sproutd):
 * not when SPROUTD_ZIG names a Zig, when the compile cache holds an extracted `zig-<host>-<version>` (marked `.complete`)
 * or its archive in `archives/`, or when the CLI cache (~/.cache/sproutboat) holds a `zig-archive-<version>-<host>` seed.
 */
export function needsZigDownload(
  version: string,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  arch: SproutdArch = DEFAULT_SPROUTD_ARCH,
): boolean {
  if (env.SPROUTD_ZIG) return false;
  const host = hostZigPlatform();
  const names = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const cache = kitCompileCache(version, arch);
  const extracted = names(cache).some(
    (name) => name.startsWith(`zig-${host}-`) && !name.endsWith(".stage") && existsSync(join(cache, name, ".complete")),
  );
  const archived = names(join(cache, "archives")).some((name) => name.startsWith(`zig-${host}-`));
  const seeded = names(join(home, ".cache/sproutboat")).some(
    (name) => name.startsWith("zig-archive-") && name.includes(`-${host}.`),
  );
  return !(extracted || archived || seeded);
}

const isDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** `sha256sum` writes `<hex>  <name>`; a bare hex line is accepted too. */
export function checksumFrom(text: string): string {
  const match = /^([0-9a-fA-F]{64})\b/m.exec(text.trim());
  if (match === null) throw new Error(`the release's .sha256 is not a SHA-256 line: ${text.trim().slice(0, 120)}`);
  return match[1]!.toLowerCase();
}

/** JSON text as an object, or undefined; a value that is not a JSON object is not one of our two contracts. */
function tryJsonObject(text: string): ReturnType<typeof jsonObject> {
  try {
    return jsonObject(parseJsonValue(text));
  } catch {
    return undefined;
  }
}

/** Read and check a kit's `manifest.json`. The kit re-checks every file's hash before it compiles; this needs the version. */
export async function readKitManifest(dir: string): Promise<SproutdKitManifest> {
  const path = resolve(dir, "manifest.json");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(`${dir} is not a sproutd compile kit: ${path} is missing`);
  }
  const manifest = tryJsonObject(text);
  if (manifest === undefined) throw new Error(`${path} is not JSON (the top level must be an object)`);
  const version = manifest.version;
  if (!isString(version) || !KIT_VERSION.test(version))
    throw new Error(`${path}: "version" is not a date version (YYYY.MM.DD[.N][-rc.K])`);
  let files: Record<string, string> | undefined;
  if (manifest.files !== undefined) {
    const listed = jsonObject(manifest.files);
    if (listed === undefined) throw new Error(`${path}: "files" is not an object`);
    files = {};
    for (const [name, hash] of Object.entries(listed)) {
      if (!safeRelative(name) || !isString(hash) || !/^[0-9a-f]{64}$/i.test(hash)) continue;
      files[name] = hash.toLowerCase();
    }
  }
  const abi = manifest.abi;
  const target = manifest.target;
  if (target !== undefined && !isString(target)) throw new Error(`${path}: "target" is not a string`);
  const read: SproutdKitManifest = { version, abi: isString(abi) ? abi : undefined };
  if (target !== undefined) read.target = target;
  if (files !== undefined && Object.keys(files).length > 0) read.files = files;
  return read;
}

const safeRelative = (name: string): boolean =>
  name !== "" && !name.startsWith("/") && !name.split(/[\\/]/).includes("..");

/** Every file the manifest lists must still hash to its entry: a flipped byte in the cache is a reason to re-download. */
async function verifyKitFiles(dir: string, manifest: SproutdKitManifest): Promise<void> {
  for (const [name, expected] of Object.entries(manifest.files ?? {})) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(resolve(dir, name)));
    } catch {
      throw new Error(`${dir}: ${name} is listed in the manifest but missing`);
    }
    if (sha256(bytes) !== expected) throw new Error(`${dir}: ${name} does not match the manifest's sha256`);
  }
}

async function requireCompile(dir: string): Promise<void> {
  if (!existsSync(resolve(dir, "compile")))
    throw new Error(`${dir} is not a sproutd compile kit: there is no compile entry`);
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    throw new Error(`could not download ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok)
    throw new Error(
      `could not download ${url}: HTTP ${response.status}${response.status === 404 ? " (is the release and its kit published?)" : ""}`,
    );
  return new Uint8Array(await response.arrayBuffer());
}

function untar(archive: string, into: string): void {
  const run = Bun.spawnSync(["tar", "-xzf", archive, "-C", into], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0)
    throw new Error(`could not unpack ${archive}: ${run.stderr.toString().trim().split("\n").slice(-4).join("\n")}`);
}

/** The release tarball holds `sproutd-kit-<version>/`; a flat archive with the files at its root is accepted too. */
async function kitRootOf(unpacked: string): Promise<string> {
  if (existsSync(join(unpacked, "manifest.json"))) return unpacked;
  const entries = await readdir(unpacked);
  const found = entries.filter((name) => existsSync(join(unpacked, name, "manifest.json")));
  if (found.length === 1) return join(unpacked, found[0]!);
  throw new Error(
    `the kit archive has no single kit directory: manifest.json is at neither its root nor one directory`,
  );
}

/** The architecture of a kit's manifest, or an error that names the target this CLI does not know. */
function archOf(manifest: SproutdKitManifest, where: string): SproutdArch {
  const found = kitArch(manifest);
  if (found === undefined)
    throw new Error(
      `${where} is a compile kit for ${manifest.target}, and sproutd runs on Linux x86-64 and arm64 only`,
    );
  return found;
}

async function cachedKit(dest: string, version: string, arch: SproutdArch): Promise<SproutdKit | undefined> {
  if (!existsSync(dest)) return undefined;
  try {
    const manifest = await readKitManifest(dest);
    if (manifest.version !== version || kitArch(manifest) !== arch) return undefined;
    await requireCompile(dest);
    await verifyKitFiles(dest, manifest);
    return { dir: dest, manifest, arch, source: "cache" };
  } catch {
    return undefined;
  }
}

/** Rename the verified kit into place. A build that got there first keeps its entry, and a broken entry is replaced. */
async function installKit(
  kitDir: string,
  dest: string,
  version: string,
  manifest: SproutdKitManifest,
  arch: SproutdArch,
): Promise<SproutdKit> {
  const existing = await cachedKit(dest, version, arch);
  if (existing !== undefined) return existing;
  if (existsSync(dest)) await rm(dest, { recursive: true, force: true });
  try {
    await rename(kitDir, dest);
    return { dir: dest, manifest, arch, source: "download" };
  } catch (error) {
    // Another build renamed its kit in between; that complete entry is as good as ours.
    const won = await cachedKit(dest, version, arch);
    if (won !== undefined) return won;
    throw error;
  }
}

/**
 * Download, verify and atomically unpack a version for one architecture. A failed check leaves no cache entry behind. The
 * x86-64 and arm64 kits of a version are two cache entries, and each is checked to be the architecture it was asked for.
 */
async function downloadKit(version: string, arch: SproutdArch, options: ResolveKitOptions): Promise<SproutdKit> {
  if (arch === "arm64") {
    const missing = arm64Missing(version);
    if (missing !== undefined) throw new Error(missing);
  }
  const root = resolve(options.cacheRoot ?? kitCacheRoot());
  const key = kitKey(version, arch);
  const dest = join(root, key);
  const cached = await cachedKit(dest, version, arch);
  if (cached !== undefined) return cached;
  await mkdir(root, { recursive: true });
  const stage = await mkdtemp(join(root, `.${key}-${randomUUID().slice(0, 8)}-`));
  try {
    const url = `${options.releaseBase ?? KIT_RELEASE_BASE}/v${version}/${kitAssetName(version, arch)}`;
    options.onDownload?.();
    options.log?.(`downloading ${url}`);
    let bytes: Uint8Array;
    try {
      bytes = await fetchBytes(url);
    } catch (error) {
      // A release from the arm64 era can still lack the arm64 kit (an rc cut without it): say that, not just "HTTP 404".
      if (arch === "arm64" && error instanceof Error && error.message.includes("HTTP 404"))
        throw new Error(noArm64(version));
      throw error;
    }
    const expected = checksumFrom(new TextDecoder().decode(await fetchBytes(`${url}.sha256`)));
    const actual = sha256(bytes);
    if (actual !== expected)
      throw new Error(`${url} does not match its .sha256 (expected ${expected}, got ${actual}); nothing was cached`);
    const archive = join(stage, kitAssetName(version, arch));
    await writeFile(archive, bytes);
    const unpacked = join(stage, "kit");
    await mkdir(unpacked);
    untar(archive, unpacked);
    const kitDir = await kitRootOf(unpacked);
    const manifest = await readKitManifest(kitDir);
    if (manifest.version !== version)
      throw new Error(`the kit in ${url} says version ${manifest.version}, not ${version}; nothing was cached`);
    if (kitArch(manifest) !== arch)
      throw new Error(
        `the kit in ${url} links for ${manifest.target ?? "x86_64"}, not ${archLabel(arch)}; nothing was cached`,
      );
    await requireCompile(kitDir);
    await verifyKitFiles(kitDir, manifest);
    const installed = await installKit(kitDir, dest, version, manifest, arch);
    options.log?.(`verified and cached ${installed.dir}`);
    return installed;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/**
 * A kit from a directory (`used as it is`) or from a version (downloaded, verified against its `.sha256`, unpacked into the
 * cache and reused). An existing directory always wins, so `--kit ./2026.12.22` is the folder, not a download.
 */
export async function resolveSproutdKit(spec: string, options: ResolveKitOptions = {}): Promise<SproutdKit> {
  const given = spec.trim();
  if (given === "") throw new Error("--kit needs a directory or a sproutd version (YYYY.MM.DD)");
  const asPath = resolve(given);
  if (await isDirectory(asPath)) {
    const manifest = await readKitManifest(asPath);
    await requireCompile(asPath);
    const arch = archOf(manifest, asPath);
    if (options.arch !== undefined && options.arch !== arch)
      throw new Error(
        `${asPath} is a compile kit for ${archLabel(arch)} (${manifest.target ?? "no target: x86-64"}), and this build is for ${archLabel(options.arch)}`,
      );
    return { dir: asPath, manifest, arch, source: "directory" };
  }
  if (!KIT_VERSION.test(given))
    throw new Error(
      `--kit ${spec}: not a directory, and not a sproutd version (YYYY.MM.DD[.N][-rc.K]); see the releases at ${KIT_RELEASE_BASE}`,
    );
  return downloadKit(given, options.arch ?? DEFAULT_SPROUTD_ARCH, options);
}

/** The first checksum in a Sproutd kit's refusal, or the raw stderr when the kit refused without a JSON line. */
export type KitRefusal = { field: string; reason: string };

/** The kit's exit 2 writes one JSON object per line (`{ reason, field }`); other stderr lines are progress, not refusals. */
export function parseKitRefusals(stderr: string): KitRefusal[] {
  const refusals: KitRefusal[] = [];
  for (const line of stderr.split("\n")) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    const object = tryJsonObject(text);
    if (object === undefined) continue;
    const { field, reason } = object;
    if (isString(field) && isString(reason)) refusals.push({ field, reason });
  }
  return refusals;
}

/** The kit's compatibility-date note (`compat: ...`), which a successful compile writes to stderr like a native build does. */
export function kitCompatNotes(stderr: string): string[] {
  return stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^compat:/i.test(line));
}

export type KitCompileResult = { code: number; stdout: string; stderr: string };

/** The kit entry is a Bun script on every host (its manifest names the lane), so run it with bun. */
export function bunRuntime(): string {
  return Bun.which("bun") ?? process.execPath;
}

/** The version of the Bun `runKitCompile` will spawn: read from that binary, so an upgrade on PATH is not invisible. */
export function bunRuntimeVersion(path: string = bunRuntime()): string {
  if (path === process.execPath && process.versions.bun !== undefined) return process.versions.bun;
  const run = Bun.spawnSync([path, "--version"], { stdout: "pipe", stderr: "pipe" });
  const version = run.stdout.toString().trim();
  if (run.exitCode !== 0 || version === "") throw new Error(`could not read the version of ${path}`);
  return version;
}

/** Run `<kit>/compile --wrangler <file> --out <dir> --cache <dir>`; exits 0 (written), 2 (refused) or a crash. */
export function runKitCompile(
  kit: SproutdKit,
  input: { wrangler: string; out: string; cache?: string },
): KitCompileResult {
  const argv = [
    bunRuntime(),
    resolve(kit.dir, "compile"),
    "--wrangler",
    resolve(input.wrangler),
    "--out",
    resolve(input.out),
  ];
  argv.push("--cache", resolve(input.cache ?? kitCompileCache(kit.manifest.version, kit.arch)));
  try {
    const run = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    return { code: run.exitCode ?? 1, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
  } catch (error) {
    return {
      code: 1,
      stdout: "",
      stderr: `could not start ${argv[0]}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export type KitBuild = {
  dir: string;
  files: string[];
  moduleSha: string;
  moduleBytes: number;
  changed: boolean;
  info: SproutdBuildInfo;
};

/** The kit's stdout ends with one JSON summary; `changed` is the one field read from it (the files themselves are the truth). */
function kitChanged(stdout: string): boolean | undefined {
  for (const line of stdout.trim().split("\n").reverse()) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const object = jsonObject(parseJsonValue(line));
      const changed = object?.changed;
      if (isBoolean(changed)) return changed;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Why the module.so in `dir` cannot be the one for `arch`: an ELF for another machine. Undefined when it is an ELF for `arch`,
 * or not an ELF this CLI reads (the daemon refuses that itself, and the tests' fake kit writes text).
 */
export async function moduleArchRefusal(dir: string, arch: SproutdArch): Promise<string | undefined> {
  let head: Uint8Array;
  try {
    head = new Uint8Array(await readFile(resolve(dir, "module.so"))).subarray(0, 20);
  } catch {
    return undefined;
  }
  const kind = describeBinary(head);
  if (kind === undefined || !kind.startsWith("Linux") || kind === archLabel(arch)) return undefined;
  return `the kit wrote a module.so for ${kind === "Linux" ? "another Linux machine" : kind}, and this build is for ${archLabel(arch)}`;
}

/** Read what the kit wrote into `--out`, the folder `sproutd serve` reads, and fail if a promised file is missing. */
export async function readKitBuild(dir: string, stdout = ""): Promise<KitBuild> {
  const modulePath = resolve(dir, "module.so");
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(modulePath));
  } catch {
    throw new Error(`the kit's compile exited 0 but wrote no module to ${modulePath}`);
  }
  const buildPath = resolve(dir, "build.json");
  let text: string;
  try {
    text = await readFile(buildPath, "utf8");
  } catch {
    throw new Error(`the kit's compile exited 0 but wrote no ${buildPath}`);
  }
  // SAFETY: build.json is the kit's own output in the CLI's schema (plan 146 section 3); the fields used here are checked below.
  const info = JSON.parse(text) as SproutdBuildInfo;
  if (info === null || info.schema !== 1 || !isString(info.name) || info.vars === undefined)
    throw new Error(`${buildPath} is not the sproutd build.json (schema 1)`);
  const files = ["module.so", "wrangler.jsonc", "build.json"].filter((name) => existsSync(resolve(dir, name)));
  return {
    dir,
    files,
    moduleSha: sha256(bytes),
    moduleBytes: bytes.byteLength,
    changed: kitChanged(stdout) ?? true,
    info,
  };
}
