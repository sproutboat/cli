/**
 * The build toolchain: a pinned Zig (the linux-x86_64 cross-compiler Porffor
 * shells out to for `--musl`) plus version stamps for the artifact manifest.
 *
 * Zig is not shipped with the CLI. The first build that needs it downloads the
 * pinned archive once to ~/.cache/sproutboat/zig-archive-<version>-<platform>.tar.xz
 * (the file the sproutd compile kit also seeds from, so a kit build does not fetch
 * it again), checks its SHA-256, and unpacks it to zig-<version>-<platform>/. No
 * Docker, no root. It comes from a random Zig community mirror with ziglang.org
 * as the last resort, because ziglang.org rate-limits the large tarballs and has
 * been timing out. Override the binary with SPROUTBOAT_ZIG=/path/to/zig, or the
 * download source with SPROUTBOAT_ZIG_URL (an http(s):// or file:// URL).
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
// @ts-expect-error Bun's file loader returns the embedded asset path in a compiled executable.
import embeddedUwsArchive from "../vendor/uwebsockets-360c276d-musl.tar.xz" with { type: "file" };
import { BEARSSL_VERSION } from "./bearssl";
import {
  cachedPorfforA21Root,
  CURRENT_ALPHA,
  PORFFOR_A26_COMMIT,
  porfforA21Version,
  standaloneChannel,
  type StandaloneChannel,
  UWS_COMMIT as TOOLCHAIN_UWS_COMMIT,
} from "@sproutboat/toolchain/a21";
import { emitLog } from "./log";
import { LINUX_TARGETS, type LinuxTarget } from "./targets";

export const ZIG_VERSION = "0.16.0";
/** The CLI's sqlite.ts builds this version; it lives here so the toolchain report needs no CLI module. */
export const SQLITE_VERSION = "3.50.4";

/** The `<arch>-<os>` platforms ziglang.org publishes a tarball for that we pin. */
export type ZigPlatform = "x86_64-linux" | "aarch64-linux" | "x86_64-macos" | "aarch64-macos";

// sha256 of the official ziglang.org tarballs for ZIG_VERSION, keyed by
// `<arch>-<os>` (the download naming). Bump alongside ZIG_VERSION.
const ZIG_SHA256 = {
  "x86_64-linux": "70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00",
  "aarch64-linux": "ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17",
  "x86_64-macos": "0387557ed1877bc6a2e1802c8391953baddba76081876301c522f52977b52ba7",
  "aarch64-macos": "b23d70deaa879b5c2d486ed3316f7eaa53e84acf6fc9cc747de152450d401489",
} satisfies Record<ZigPlatform, string>;

// The Porffor identity is the toolchain package's pin (one alpha at a time). PORFFOR_VERSION overrides.
// When bumping this pin (#55): run the monorepo's `bun run diff` against the
// frozen reference handlers and update its COMPAT.md for any new mismatch before
// releasing — the alpha compiler's output can shift between pins. Checked by
// hand at bump time, not in CI.
// The uWebSockets commit the standalone server is compiled against: the toolchain's vendored server sources pin it.
const UWS_COMMIT_FULL = TOOLCHAIN_UWS_COMMIT;
const UWS_COMMIT = UWS_COMMIT_FULL.slice(0, 8);

// `vendor/uwebsockets-<UWS_COMMIT>-musl.tar.xz` ships in the package: the
// checked-out, patched, `zig cc -target x86_64-linux-musl`-built uWebSockets
// tree (headers + `uSockets/uSockets.a`). Regenerate + re-pin the sha whenever
// the toolchain's uWebSockets commit or patches change — `bun tools/prebuild-uws.ts`
// or the `uws-prebuild` workflow.
const UWS_TARBALL_SHA256 = "e83736f3f8cf9d56a1ebe6ea61625a7af12386763374d47c14cff472ada7484a";

function platformKey(): ZigPlatform {
  const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : null;
  const os = process.platform === "linux" ? "linux" : process.platform === "darwin" ? "macos" : null;
  if (!arch || !os)
    throw new Error(
      `no pinned Zig for ${process.platform}/${process.arch} — set SPROUTBOAT_ZIG to a zig ${ZIG_VERSION} binary`,
    );
  return `${arch}-${os}`;
}

export class ZigToolchainError extends Error {
  constructor(
    readonly kind: "download" | "integrity" | "archive" | "cache" | "compiler" | "unsupported",
    message: string,
  ) {
    super(message);
  }
}

export type EnsureZigOptions = {
  cacheRoot?: string;
  platform?: ZigPlatform;
  url?: string;
  expectedSha256?: string;
  fetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  /** Test hook: release acquisition always validates the cross-C++ toolchain. */
  validate?: boolean;
  /** Called once, when a network fetch of the archive starts (never for a cached or seeded archive). It replaces the default log line. */
  onDownload?: () => void;
};

export type EnsureZigArchiveOptions = Pick<
  EnsureZigOptions,
  "cacheRoot" | "url" | "expectedSha256" | "fetcher" | "timeoutMs" | "onDownload"
> & {
  /** Another way out for the caller to name in the error when the download fails, such as an override only it honours. */
  alternative?: string;
};

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  hash.update(await readFile(path));
  return hash.digest("hex");
}

async function zigComplete(dir: string, key: ZigPlatform, expectedArchive: string): Promise<boolean> {
  try {
    // SAFETY: this manifest is private data written below; its values are only
    // accepted when the immutable identity and binary digest both match.
    const manifest = JSON.parse(await readFile(resolve(dir, ".sproutboat-complete"), "utf8")) as {
      version?: string;
      platform?: string;
      archiveSha256?: string;
      binarySha256?: string;
      cValidated?: boolean;
    };
    const bin = resolve(dir, "zig");
    return (
      manifest.version === ZIG_VERSION &&
      manifest.platform === key &&
      manifest.archiveSha256 === expectedArchive &&
      manifest.binarySha256 !== undefined &&
      manifest.cValidated !== undefined &&
      (await sha256File(bin)) === manifest.binarySha256
    );
  } catch {
    return false;
  }
}

// Zig asks tooling not to hammer ziglang.org for the multi-megabyte tarballs:
// pick a random community mirror and keep the official host only as a last
// resort. https://ziglang.org/download/community-mirrors.txt
const ZIG_MIRRORS_URL = "https://ziglang.org/download/community-mirrors.txt";

function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

/**
 * Ordered list of URLs to try for the pinned Zig tarball: the community mirrors
 * (shuffled) followed by ziglang.org. Falls back to ziglang.org alone if the
 * mirror list itself is unreachable.
 */
async function zigDownloadUrls(
  key: ZigPlatform,
  fetcher: NonNullable<EnsureZigOptions["fetcher"]>,
  timeoutMs: number,
): Promise<string[]> {
  const file = `zig-${key}-${ZIG_VERSION}.tar.xz`;
  const official = `https://ziglang.org/download/${ZIG_VERSION}/${file}`;
  try {
    const response = await fetcher(ZIG_MIRRORS_URL, { signal: AbortSignal.timeout(Math.min(timeoutMs, 10_000)) });
    if (response.ok) {
      const mirrors = (await response.text())
        .split(/\s+/)
        .filter((line) => line.startsWith("https://"))
        .map((base) => `${base.replace(/\/+$/, "")}/${file}`);
      if (mirrors.length > 0) return [...shuffle(mirrors), official];
    }
  } catch {
    // Mirror list unreachable: the official host is the only option left.
  }
  return [official];
}

/** Confirm the downloaded compiler can produce the C target Sproutboat builds. */
async function validateZigTarget(bin: string, root: string): Promise<void> {
  const stage = resolve(root, `.zig-c-probe-${process.pid}-${crypto.randomUUID()}`);
  try {
    await mkdir(stage);
    const source = resolve(stage, "main.c");
    const out = resolve(stage, "probe");
    await writeFile(source, "int main() { return 0; }\n");
    const child = Bun.spawn([bin, "cc", "-target", "x86_64-linux-musl", "-static", source, "-o", out], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0 || !existsSync(out))
      throw new ZigToolchainError(
        "compiler",
        `pinned Zig cannot link a linux-x86_64-musl C binary: ${stderr.trim() || `exit ${code}`}\n` +
          "Set SPROUTBOAT_ZIG to a working Zig binary, then run `sproutboat toolchain doctor`.",
      );
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function downloadZig(
  urls: string[],
  path: string,
  fetcher: NonNullable<EnsureZigOptions["fetcher"]>,
  timeoutMs: number,
): Promise<void> {
  // One shot per mirror; two at the single fallback URL so a lone flaky host
  // still gets a retry.
  const attemptsPer = urls.length > 1 ? 1 : 2;
  const failures: string[] = [];
  for (const url of urls) {
    for (let attempt = 0; attempt < attemptsPer; attempt++) {
      try {
        const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await writeFile(path, new Uint8Array(await response.arrayBuffer()));
        return;
      } catch (error) {
        failures.push(`${url}: ${String(error)}`);
      }
    }
  }
  throw new ZigToolchainError("download", `could not download pinned Zig\n  ${failures.join("\n  ")}`);
}

async function waitForZigPublisher(
  dir: string,
  lock: string,
  key: ZigPlatform,
  expected: string,
): Promise<string | null> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await zigComplete(dir, key, expected)) return resolve(dir, "zig");
    if (!existsSync(lock)) return null;
    if (Date.now() - (await stat(lock)).mtimeMs > 5 * 60_000) {
      await rm(lock, { recursive: true, force: true });
      return null;
    }
    await Bun.sleep(25);
  }
  throw new ZigToolchainError("cache", `timed out waiting for Zig cache lock ${lock}`);
}

/** Absolute path to a verified Zig binary, downloading it on first use. */
export async function ensureZig(options: EnsureZigOptions = {}): Promise<string> {
  const override = process.env.SPROUTBOAT_ZIG;
  if (override) {
    if (!existsSync(override)) throw new ZigToolchainError("unsupported", `SPROUTBOAT_ZIG=${override} does not exist`);
    return override;
  }
  const key = options.platform ?? platformKey();
  const root = resolve(
    options.cacheRoot ?? process.env.SPROUTBOAT_TOOLCHAIN_CACHE ?? resolve(homedir(), ".cache/sproutboat"),
  );
  // Older builds cached Zig at `zig-<version>/` with no platform suffix; nothing
  // reads that layout now, so drop it rather than leave it as dead weight.
  const legacy = resolve(root, `zig-${ZIG_VERSION}`);
  if (existsSync(legacy)) await rm(legacy, { recursive: true, force: true }).catch(() => {});
  const dir = resolve(root, `zig-${ZIG_VERSION}-${key}`);
  const expected = options.expectedSha256 ?? ZIG_SHA256[key];
  if (await zigComplete(dir, key, expected)) return resolve(dir, "zig");
  await mkdir(root, { recursive: true });
  const lock = `${dir}.lock`;
  try {
    await mkdir(lock);
  } catch {
    const published = await waitForZigPublisher(dir, lock, key, expected);
    if (published) return published;
    return ensureZig(options);
  }
  const stage = resolve(root, `.zig-${ZIG_VERSION}-${key}-${process.pid}-${crypto.randomUUID()}`);
  try {
    if (await zigComplete(dir, key, expected)) return resolve(dir, "zig");
    await rm(dir, { recursive: true, force: true });
    await mkdir(stage);
    // The compressed archive stays in the cache next to the unpacked tree: a corrupt tree is unpacked again from it
    // with no network, and the sproutd compile kit seeds its own Zig from the same file.
    const archive = await ensureZigArchive(key, {
      cacheRoot: options.cacheRoot,
      url: options.url,
      expectedSha256: expected,
      fetcher: options.fetcher,
      timeoutMs: options.timeoutMs,
      onDownload: options.onDownload,
      alternative: `set SPROUTBOAT_ZIG to a Zig ${ZIG_VERSION} binary`,
    });
    const untar = Bun.spawn(["tar", "-xJf", archive, "-C", stage, "--strip-components=1"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, err] = await Promise.all([untar.exited, new Response(untar.stderr).text()]);
    if (code !== 0)
      throw new ZigToolchainError("archive", `could not extract Zig (needs \`tar\` with xz support): ${err.trim()}`);
    const bin = resolve(stage, "zig");
    if (!existsSync(bin)) throw new ZigToolchainError("archive", "Zig archive did not contain a `zig` binary");
    await chmod(bin, 0o755);
    if (options.validate !== false) await validateZigTarget(bin, root);
    await writeFile(
      resolve(stage, ".sproutboat-complete"),
      JSON.stringify({
        version: ZIG_VERSION,
        platform: key,
        archiveSha256: expected,
        binarySha256: await sha256File(bin),
        cValidated: options.validate !== false,
      }),
      { mode: 0o444 },
    );
    await rename(stage, dir);
    return resolve(dir, "zig");
  } finally {
    await rm(stage, { recursive: true, force: true });
    await rm(lock, { recursive: true, force: true });
  }
}

const zigArchiveName = (platform: ZigPlatform): string => `zig-archive-${ZIG_VERSION}-${platform}.tar.xz`;

/** The sproutd compile kit keeps the archive it downloaded in `sproutd-kit/compile-<kit version>/archives/`. */
function kitArchives(root: string, platform: ZigPlatform): string[] {
  const kits = resolve(root, "sproutd-kit");
  try {
    return readdirSync(kits)
      .filter((name) => name.startsWith("compile-"))
      .map((name) => resolve(kits, name, "archives", `zig-${platform}-${ZIG_VERSION}.tar.xz`));
  } catch {
    return [];
  }
}

function downloadHint(platform: ZigPlatform, archive: string, alternative: string | undefined): string {
  const file = `zig-${platform}-${ZIG_VERSION}.tar.xz`;
  return [
    "  Zig is downloaded on the first build that needs it (about 55 MB) and cached; this machine could not reach a mirror.",
    "  Retry with a network connection, or",
    `  put the verified ${file} at ${archive}, or`,
    `  set SPROUTBOAT_ZIG_URL to a mirror (http(s):// or file://) that serves ${file}${alternative ? `, or ${alternative}` : ""}.`,
  ].join("\n");
}

/**
 * The verified, compressed Zig archive for `platform` (this host's, or another target's for a build that cross-stages one),
 * not extracted. One file per version and platform at `<cacheRoot>/zig-archive-<version>-<platform>.tar.xz`, the name the
 * sproutd compile kit seeds from, so the CLI's standalone build and a kit build fetch Zig once between them. An archive the kit
 * downloaded first (`sproutd-kit/compile-*\/archives/`), or one in the default cache when `SPROUTBOAT_TOOLCHAIN_CACHE` points
 * elsewhere, is copied in instead of fetched. Anything that does not match the pinned SHA-256 is refused and never cached.
 */
export async function ensureZigArchive(platform: ZigPlatform, options: EnsureZigArchiveOptions = {}): Promise<string> {
  const root = resolve(
    options.cacheRoot ?? process.env.SPROUTBOAT_TOOLCHAIN_CACHE ?? resolve(homedir(), ".cache/sproutboat"),
  );
  const archive = resolve(root, zigArchiveName(platform));
  const expected = options.expectedSha256 ?? ZIG_SHA256[platform];
  if (existsSync(archive) && (await sha256File(archive)) === expected) return archive;
  await mkdir(root, { recursive: true });
  const stage = `${archive}.${process.pid}.${crypto.randomUUID()}`;
  const defaultRoot = resolve(homedir(), ".cache/sproutboat");
  const roots = options.cacheRoot === undefined && root !== defaultRoot ? [root, defaultRoot] : [root];
  const seeds = roots.flatMap((from) => [resolve(from, zigArchiveName(platform)), ...kitArchives(from, platform)]);
  for (const seed of seeds) {
    if (seed === archive || !existsSync(seed)) continue;
    try {
      await copyFile(seed, stage);
      if ((await sha256File(stage)) === expected) {
        await rename(stage, archive);
        return archive;
      }
    } catch {
      // an unreadable or foreign seed is not a reason to stop: the download below is the source of truth
    }
    await rm(stage, { force: true });
  }
  const fetcher = options.fetcher ?? fetch;
  const sourceUrl = options.url ?? process.env.SPROUTBOAT_ZIG_URL;
  const urls = sourceUrl ? [sourceUrl] : await zigDownloadUrls(platform, fetcher, options.timeoutMs ?? 30_000);
  if (options.onDownload) options.onDownload();
  else
    emitLog({
      kind: "info",
      toolchainDownload: true,
      message:
        `Downloading Zig ${ZIG_VERSION} (${platform}, about 55 MB, one-time) to ${root}` +
        ` from ${urls[0]}${urls.length > 1 ? ` and ${urls.length - 1} fallback${urls.length === 2 ? "" : "s"}` : ""}...`,
    });
  try {
    await downloadZig(urls, stage, fetcher, options.timeoutMs ?? 120_000);
    const actual = await sha256File(stage);
    if (actual !== expected)
      throw new ZigToolchainError(
        "integrity",
        `Zig archive sha256 mismatch, refused and not cached\n  expected ${expected}\n  got      ${actual}`,
      );
    await rename(stage, archive);
    return archive;
  } catch (error) {
    await rm(stage, { force: true });
    if (error instanceof ZigToolchainError && error.kind === "download")
      throw new ZigToolchainError(
        "download",
        `${error.message}\n${downloadHint(platform, archive, options.alternative)}`,
      );
    throw error;
  }
}

/** `cc [args...]`/`cxx [args...]`/`ar [args...]`, each as `[bin, ...leadingArgs]`
 *  ready to spread before a call's own arguments. */
export type HostCompiler = { cc: string[]; cxx: string[]; ar: string[]; usingZig: boolean };

/**
 * The C/C++/archiver toolchain for a **host** build (`dev`, `build --target
 * host`, and every host-native object BearSSL/SQLite/uWebSockets compile).
 *
 * Prefers whatever the machine already has — no download, and unchanged
 * behavior for every developer with Xcode Command Line Tools / build-essential
 * installed. Falls back to the pinned Zig (already vendored for the musl
 * cross-target) as a cross-compiler pointed at this same host, so the packaged
 * CLI needs no system C toolchain at all — Zig ships a real native codegen
 * backend for the host triple, not just cross-musl.
 */
export async function resolveHostCompiler(): Promise<HostCompiler> {
  const cc = process.env.CC;
  const cxx = process.env.CXX;
  const ar = process.env.AR;
  const haveCc = Boolean(cc || Bun.which("cc"));
  const haveAr = Boolean(ar || Bun.which("ar"));
  if (haveCc && haveAr) return { cc: [cc || "cc"], cxx: [cxx || "c++"], ar: [ar || "ar"], usingZig: false };
  const zigBin = await ensureZig();
  const [arch, os] = platformKey().split("-");
  const triple = os === "macos" ? `${arch}-macos` : `${arch}-linux-gnu`;
  return {
    cc: [zigBin, "cc", "-target", triple],
    cxx: [zigBin, "c++", "-target", triple],
    ar: [zigBin, "ar"],
    usingZig: true,
  };
}

/**
 * What identifies the compiler a host build uses: its argv, its `--version` banner and the platform. Part of
 * the compile-cache key, so a host binary is never reused across compilers.
 */
export async function hostCompilerIdentity(): Promise<string> {
  const { cc, cxx } = await resolveHostCompiler();
  const banner = (argv: string[]) => {
    const run = Bun.spawnSync([...argv, "--version"], { stdout: "pipe", stderr: "pipe" });
    return run.stdout.toString().split("\n")[0] ?? "";
  };
  return [process.platform, process.arch, cc.join(" "), banner(cc), cxx.join(" "), banner(cxx)].join("|");
}

export type ToolchainDoctor = {
  host: `${string}/${string}`;
  cacheRoot: string;
  porffor: { version: string; path: string; override: string | null; present: boolean };
  zig: {
    version: string;
    platform: ZigPlatform | null;
    path: string | null;
    override: string | null;
    present: boolean;
  };
  sqlite: { version: string; path: string; present: boolean };
  bearssl: { version: string; path: string; present: boolean };
  prerequisites: { cc: string | null; ar: string | null; tar: string | null; xcrun: string | null; sdk: string | null };
};

/** Inspect the selected toolchain without downloading, compiling, or mutating a cache. */
export function inspectToolchain(): ToolchainDoctor {
  const cacheRoot = resolve(process.env.SPROUTBOAT_TOOLCHAIN_CACHE ?? resolve(homedir(), ".cache/sproutboat"));
  const porfforOverride = process.env.SPROUTBOAT_PORFFOR_DIR ? resolve(process.env.SPROUTBOAT_PORFFOR_DIR) : null;
  const zigOverride = process.env.SPROUTBOAT_ZIG ? resolve(process.env.SPROUTBOAT_ZIG) : null;
  let platform: ZigPlatform | null = null;
  try {
    platform = platformKey();
  } catch {
    /* doctor reports an unsupported host instead of throwing before its diagnostics */
  }
  const zigPath = zigOverride ?? (platform ? resolve(cacheRoot, `zig-${ZIG_VERSION}-${platform}`, "zig") : null);
  const porfforPath = porfforOverride ?? cachedPorfforA21Root(CURRENT_ALPHA, cacheRoot);
  const sqlitePath = resolve(cacheRoot, `sqlite-${SQLITE_VERSION}`);
  const bearsslPath = resolve(cacheRoot, `bearssl-${BEARSSL_VERSION}`);
  const which = (name: string): string | null => Bun.which(name, { PATH: process.env.PATH ?? "" });
  const xcrun = process.platform === "darwin" ? which("xcrun") : null;
  const sdk = (() => {
    if (!xcrun) return null;
    const probe = Bun.spawnSync([xcrun, "--show-sdk-path"], { stdout: "pipe", stderr: "ignore" });
    return probe.exitCode === 0 ? probe.stdout.toString().trim() || null : null;
  })();
  return {
    host: `${process.arch}/${process.platform}`,
    cacheRoot,
    porffor: {
      version: porfforVersion(),
      path: porfforPath,
      override: porfforOverride,
      present: existsSync(resolve(porfforPath, "runtime/index.js")),
    },
    zig: {
      version: ZIG_VERSION,
      platform,
      path: zigPath,
      override: zigOverride,
      present: Boolean(zigPath && existsSync(zigPath)),
    },
    sqlite: { version: SQLITE_VERSION, path: sqlitePath, present: existsSync(sqlitePath) },
    bearssl: { version: BEARSSL_VERSION, path: bearsslPath, present: existsSync(bearsslPath) },
    prerequisites: {
      cc: which(process.env.CC ?? "cc"),
      ar: which(process.env.AR ?? "ar"),
      tar: which("tar"),
      xcrun,
      sdk,
    },
  };
}

export function uwsCommitFull(): string {
  return UWS_COMMIT_FULL;
}

/** Thrown when the prebuilt uWebSockets archive is missing or fails its checksum. */
export class UwsUnavailableError extends Error {}

/** Path to the vendored prebuilt archive for the given short commit. */
export function uwsVendorArchive(short: string): string {
  return short === UWS_COMMIT_FULL.slice(0, 8)
    ? embeddedUwsArchive
    : resolve(import.meta.dir, "..", "vendor", `uwebsockets-${short}-musl.tar.xz`);
}

const UWS_REQUIRED = ["src/App.h", "uSockets/uSockets.a"];

async function uwsComplete(dir: string, command?: string[]): Promise<boolean> {
  try {
    // SAFETY: this manifest is private data written below. The files it names
    // are fixed by this module and each recorded digest is recomputed.
    const manifest = JSON.parse(await readFile(resolve(dir, ".sproutboat-complete"), "utf8")) as {
      files?: Record<string, string>;
      command?: string[];
    };
    return (
      (command === undefined || JSON.stringify(manifest.command) === JSON.stringify(command)) &&
      (
        await Promise.all(
          UWS_REQUIRED.map(async (file) => (await sha256File(resolve(dir, file))) === manifest.files?.[file]),
        )
      ).every(Boolean)
    );
  } catch {
    return false;
  }
}

async function writeUwsManifest(dir: string, command?: string[]): Promise<void> {
  const files = Object.fromEntries(
    await Promise.all(UWS_REQUIRED.map(async (file) => [file, await sha256File(resolve(dir, file))] as const)),
  );
  const manifest = resolve(dir, ".sproutboat-complete");
  const stage = `${manifest}.${process.pid}.${crypto.randomUUID()}`;
  await writeFile(stage, JSON.stringify({ files, command }), { mode: 0o444 });
  await rename(stage, manifest);
}

/** Serialize cache reconstruction and recover a lock left by an interrupted build. */
async function withUwsLock<T>(dir: string, action: () => Promise<T>): Promise<T> {
  await mkdir(dirname(dir), { recursive: true });
  const lock = `${dir}.lock`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch {
      if (Date.now() > deadline) throw new UwsUnavailableError(`timed out waiting for uWebSockets cache lock ${lock}`);
      try {
        if (Date.now() - (await stat(lock)).mtimeMs > 5 * 60_000) await rm(lock, { recursive: true, force: true });
      } catch {
        /* the active publisher released the lock between stat and rm */
      }
      await Bun.sleep(25);
    }
  }
  try {
    return await action();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/**
 * Seed `~/.cache/porffor/deps/uWebSockets-<commit>-musl/` with the checked-out,
 * patched, `x86_64-linux-musl`-built uWebSockets tree so Porffor's own
 * `ensureUWebSockets` / `ensureUSocketsBuilt` short-circuit — the first build
 * then needs no `git` and no `make`, only Zig.
 *
 * The archive ships in the package (`vendor/`). No-ops if the cache is already
 * populated. Throws `UwsUnavailableError` if the archive is missing or fails its
 * checksum; the caller decides whether to fall back to Porffor's git + make path.
 *
 * `SPROUTBOAT_UWS_TARBALL=/path/to/archive.tar.xz` overrides the vendored one.
 */
export async function ensureUWebSockets(): Promise<void> {
  const commit = uwsCommitFull();
  const short = commit.slice(0, 8);
  const depsRoot = resolve(homedir(), ".cache/porffor/deps");
  const dir = resolve(depsRoot, `uWebSockets-${commit}-musl`);
  if (await uwsComplete(dir)) return;

  await withUwsLock(dir, async () => {
    if (await uwsComplete(dir)) return;
    const archive = process.env.SPROUTBOAT_UWS_TARBALL || uwsVendorArchive(short);
    if (!existsSync(archive)) {
      throw new UwsUnavailableError(
        process.env.SPROUTBOAT_UWS_TARBALL
          ? `SPROUTBOAT_UWS_TARBALL=${archive} does not exist`
          : `no vendored uWebSockets archive at ${archive} (porffor pin moved? run \`bun tools/prebuild-uws.ts\`)`,
      );
    }
    if (!process.env.SPROUTBOAT_UWS_TARBALL) {
      const actual = await sha256File(archive);
      if (actual !== UWS_TARBALL_SHA256) {
        throw new UwsUnavailableError(
          `vendored uWebSockets sha256 mismatch\n  expected ${UWS_TARBALL_SHA256}\n  got      ${actual}`,
        );
      }
    }
    await extractUws(archive, dir);
  });
}

/** Unpack the vendored source tree into `dir`. */
async function extractUws(archive: string, dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  // External programs cannot read Bun's virtual /$bunfs paths. Materialize the
  // embedded release asset inside the destination before handing it to tar.
  const readableArchive = archive.includes("/$bunfs/") ? resolve(dir, ".sproutboat-uwebsockets.tar.xz") : archive;
  if (readableArchive !== archive) await Bun.write(readableArchive, Bun.file(archive));
  const untar = Bun.spawn(["tar", "-xJf", readableArchive, "-C", dir, "--strip-components=1"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, err] = await Promise.all([untar.exited, new Response(untar.stderr).text()]);
  if (readableArchive !== archive) await rm(readableArchive, { force: true });
  if (code !== 0) {
    await rm(dir, { recursive: true, force: true });
    throw new UwsUnavailableError(`could not extract vendored uWebSockets: ${err.trim()}`);
  }
  try {
    await writeUwsManifest(dir);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw new UwsUnavailableError(`could not validate vendored uWebSockets: ${String(error)}`);
  }
}

/**
 * The same seeding for a **host** build (`dev`, `build --target host`,
 * `--standalone` on this machine).
 *
 * The vendored archive is a full checkout, so the sources are the same for
 * every target; only `uSockets.a` is target-specific. Porffor would build that
 * with `make -C uSockets`, which is where the `git` and `make` requirements on
 * a first build came from. Compiling the thirteen C files directly removes
 * both, and adds no new dependency: a host build already needs a C compiler,
 * because that is what Porffor compiles its own generated C with.
 *
 * Flags mirror the uSockets makefile's default target with the WITH_* switches
 * Porffor passes (all off): `-std=c11 -Isrc -DLIBUS_NO_SSL -flto -O3`, then
 * `ar rvs`. Nothing here is a judgement call; it is that recipe.
 */
export async function ensureUWebSocketsHost(): Promise<void> {
  const commit = uwsCommitFull();
  const dir = resolve(homedir(), ".cache/porffor/deps", `uWebSockets-${commit}`);
  const uSockets = resolve(dir, "uSockets");
  const archivePath = resolve(uSockets, "uSockets.a");
  const { cc, ar, usingZig } = await resolveHostCompiler();
  const command = [cc.join(" "), ar.join(" ")];
  if (await uwsComplete(dir, command)) return;

  await withUwsLock(dir, async () => {
    if (await uwsComplete(dir, command)) return;
    const vendored = process.env.SPROUTBOAT_UWS_TARBALL || uwsVendorArchive(commit.slice(0, 8));
    if (!existsSync(vendored)) throw new UwsUnavailableError(`no vendored uWebSockets archive at ${vendored}`);
    if (!process.env.SPROUTBOAT_UWS_TARBALL) {
      const actual = await sha256File(vendored);
      if (actual !== UWS_TARBALL_SHA256) {
        throw new UwsUnavailableError(
          `vendored uWebSockets sha256 mismatch\n  expected ${UWS_TARBALL_SHA256}\n  got      ${actual}`,
        );
      }
    }
    await extractUws(vendored, dir);

    // The archive carries the musl-built uSockets.a. Linking that into a host
    // binary fails in a way nobody would connect to this, so it goes first.
    await rm(archivePath, { force: true });

    const sources = ["src/*.c", "src/eventing/*.c", "src/crypto/*.c", "src/io_uring/*.c"];
    // Zig's cc needs `-fuse-ld=lld` wired up for LTO at link time; this is a
    // `-c`-only compile step with no link, so LTO just isn't worth chasing here.
    const flto = usingZig ? "" : "-flto ";
    const compile = Bun.spawn(
      ["sh", "-c", `${command[0]} -std=c11 -Isrc -DLIBUS_NO_SSL ${flto}-O3 -c ${sources.join(" ")}`],
      { cwd: uSockets, stdout: "pipe", stderr: "pipe" },
    );
    const [ccCode, ccErr] = await Promise.all([compile.exited, new Response(compile.stderr).text()]);
    if (ccCode !== 0) {
      throw new UwsUnavailableError(
        `could not compile uSockets with ${command[0]}: ${ccErr.trim().split("\n").slice(-3).join(" ")}`,
      );
    }

    const archiveStep = Bun.spawn(["sh", "-c", `${command[1]} rvs uSockets.a *.o`], {
      cwd: uSockets,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [arCode, arErr] = await Promise.all([archiveStep.exited, new Response(archiveStep.stderr).text()]);
    if (arCode !== 0 || !existsSync(archivePath)) {
      throw new UwsUnavailableError(`could not archive uSockets with ${command[1]}: ${arErr.trim()}`);
    }
    await writeUwsManifest(dir, command);
  });
}

/** The Porffor release a build compiles with, on the standalone channel it uses (default: the environment's). */
export function porfforVersion(channel: StandaloneChannel = standaloneChannel()): string {
  if (process.env.PORFFOR_VERSION) return process.env.PORFFOR_VERSION;
  return porfforA21Version(channel);
}

export function esbuildVersion(): string {
  // Legacy artifact field, retained so older control planes can read manifests.
  // Handler bundling uses Bun.build and Porffor alpha 10 needs no esbuild binary.
  return "unused";
}

function uwsCommit(): string {
  return UWS_COMMIT;
}

/** Compact provenance string for the artifact manifest. */
export function toolchainStamp(): string {
  return `zig-musl/${ZIG_VERSION}+porffor/${PORFFOR_A26_COMMIT}+uws/${uwsCommit()}`;
}

/**
 * Zero-drop restart (docs/standalone.md): a standalone binary's uSockets asks the binary for an
 * inherited listening socket (systemd socket activation, or the predecessor of a SIGUSR2 restart)
 * before it binds one. uSockets has no such hook, so its `bsd_create_listen_socket` gets one line, the
 * same one sproutd's host build adds: a weak reference to `sb_inherited_listen_fd`, which the
 * toolchain's native server defines. Anchored and idempotent, like every edit here.
 */
const USOCKETS_LISTEN_ANCHOR =
  "LIBUS_SOCKET_DESCRIPTOR bsd_create_listen_socket(const char *host, int port, int options) {\n";
const USOCKETS_LISTEN_HOOK =
  "    extern int sb_inherited_listen_fd(const char *, int) __attribute__((weak));\n" +
  "    if (sb_inherited_listen_fd) { int inherited = sb_inherited_listen_fd(host, port); if (inherited >= 0) return inherited; }\n";
/** Bump when the hook above changes: it is part of the cache stamp, so a stale tree is rebuilt. */
const USOCKETS_HOOK_VERSION = "listen-hook-1";

export async function patchUSocketsListenHook(uSocketsDir: string): Promise<void> {
  const file = resolve(uSocketsDir, "src/bsd.c");
  const text = await readFile(file, "utf8");
  if (text.includes("sb_inherited_listen_fd")) return;
  if (text.split(USOCKETS_LISTEN_ANCHOR).length !== 2)
    throw new UwsUnavailableError(`uSockets bsd.c changed: the listen-socket anchor is gone (${file})`);
  await writeFile(file, text.replace(USOCKETS_LISTEN_ANCHOR, USOCKETS_LISTEN_ANCHOR + USOCKETS_LISTEN_HOOK));
}

/**
 * The uWebSockets tree for a **standalone** Linux binary, built for `target`'s architecture.
 *
 * Same seeding as `ensureUWebSockets` (the vendored archive is a full checkout, and only
 * `uSockets.a` depends on the target), but uSockets is compiled here, from the patched source, with
 * the pinned Zig: for x86_64 as well as arm64, so the one recipe is the one that is tested. The tree
 * lives beside the broker's (`-musl`), in `-musl-sa-<arch>`, so a deploy build keeps its unpatched
 * uSockets. Porffor is pointed at it with `SB_UWS_VARIANT` (see the toolchain's patchMuslTarget).
 *
 * Returns the variant name to pass as `SB_UWS_VARIANT`.
 */
export async function ensureUWebSocketsStandalone(target: LinuxTarget, zigBin: string): Promise<string> {
  const { arch, triple } = LINUX_TARGETS[target];
  const variant = `sa-${arch}`;
  const commit = uwsCommitFull();
  const dir = resolve(homedir(), ".cache/porffor/deps", `uWebSockets-${commit}-musl-${variant}`);
  const command = [zigBin, "cc", "-target", triple, "-std=c11", "-DLIBUS_NO_SSL", "-O3", USOCKETS_HOOK_VERSION];
  if (await uwsComplete(dir, command)) return variant;

  await withUwsLock(dir, async () => {
    if (await uwsComplete(dir, command)) return;
    const vendored = process.env.SPROUTBOAT_UWS_TARBALL || uwsVendorArchive(commit.slice(0, 8));
    if (!existsSync(vendored)) throw new UwsUnavailableError(`no vendored uWebSockets archive at ${vendored}`);
    if (!process.env.SPROUTBOAT_UWS_TARBALL) {
      const actual = await sha256File(vendored);
      if (actual !== UWS_TARBALL_SHA256) {
        throw new UwsUnavailableError(
          `vendored uWebSockets sha256 mismatch\n  expected ${UWS_TARBALL_SHA256}\n  got      ${actual}`,
        );
      }
    }
    await extractUws(vendored, dir);
    const uSockets = resolve(dir, "uSockets");
    // The archive carries a prebuilt x86_64 uSockets.a and its object; neither is this target's.
    await rm(resolve(uSockets, "uSockets.a"), { force: true });
    await rm(resolve(uSockets, "bsd.o"), { force: true });
    await patchUSocketsListenHook(uSockets);

    const sources = ["src/*.c", "src/eventing/*.c", "src/crypto/*.c", "src/io_uring/*.c"];
    const build = Bun.spawn(
      [
        "sh",
        "-c",
        `"${zigBin}" cc -target ${triple} -std=c11 -Isrc -DLIBUS_NO_SSL -O3 -c ${sources.join(" ")} && ` +
          `"${zigBin}" ar rcs uSockets.a *.o && rm -f *.o`,
      ],
      { cwd: uSockets, stdout: "pipe", stderr: "pipe" },
    );
    const [code, err] = await Promise.all([build.exited, new Response(build.stderr).text()]);
    if (code !== 0 || !existsSync(resolve(uSockets, "uSockets.a"))) {
      throw new UwsUnavailableError(
        `could not build uSockets for ${triple}: ${err.trim().split("\n").slice(-3).join(" ")}`,
      );
    }
    await writeUwsManifest(dir, command);
  });
  return variant;
}
