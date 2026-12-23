/**
 * A kit admits an app only when Porffor, on the kit's Bun, emits the generation's shared runtime byte for byte: Bun 1.4.5 and
 * 1.5.0 parse the String.raw Intl polyfill to different offsets, hence `abi: commonFunctions`. So the kit runs on its exact Bun.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { isString, jsonObject, parseJsonValue } from "./json";

/** sproutd's release workflow builds every kit's generation on this Bun (bun-version in release.yml, 2026.12.10 to 2026.12.23). */
export const RELEASE_KIT_BUN = "1.4.5";

/** `bun-<os>-<cpu>.zip` of each pinned Bun, from Bun's SHASUMS256.txt; the Linux ones are the sproutd installer's pins. */
export const KIT_BUN_SHA256: ReadonlyMap<string, string> = new Map([
  ["1.4.5/darwin-aarch64", "b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10"],
  ["1.4.5/darwin-x64", "a4972e778cce4b6a194d7d289f326aa61576d71d80b7a53e9da2f3739566e5fd"],
  ["1.4.5/linux-aarch64", "18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84"],
  ["1.4.5/linux-x64", "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb"],
]);

export const KIT_BUN_ENV = "SPROUTBOAT_KIT_BUN";

/**
 * The Bun a kit's generation was built with: `generation/manifest.json` `bunVersion` (kits that record it), else the Bun
 * every release kit so far was built with.
 */
export function kitBunVersion(kitDir: string): string {
  try {
    const manifest = jsonObject(parseJsonValue(readFileSync(join(kitDir, "generation", "manifest.json"), "utf8")));
    const recorded = manifest?.bunVersion;
    if (isString(recorded) && /^\d+\.\d+\.\d+$/.test(recorded)) return recorded;
  } catch {
    // no generation manifest, or not JSON: a release kit from before the field
  }
  return RELEASE_KIT_BUN;
}

export type KitBun = {
  path: string;
  version: string;
  /** `env`: SPROUTBOAT_KIT_BUN; `path`: the `bun` on PATH; `runtime`: the Bun running the CLI; `cache`/`download`: the pinned one. */
  source: "env" | "path" | "runtime" | "cache" | "download";
};

export type ResolveKitBunOptions = {
  env?: Record<string, string | undefined>;
  /** Where `bun` is on PATH; injected by tests. */
  which?: () => string | null;
  /** The Bun running the CLI, when it is a plain `bun` (a compiled `sproutboat` executable is not one). */
  runtime?: { path: string; version: string } | undefined;
  versionOf?: (path: string) => string | undefined;
  cacheRoot: string;
  host?: string;
  fetcher?: (url: string) => Promise<Response>;
  releaseBase?: string;
  /** `version/host` to the sha256 of Bun's zip; KIT_BUN_SHA256 unless a test serves its own archive. */
  pins?: ReadonlyMap<string, string>;
  /** Called once, just before Bun is downloaded. */
  onDownload?: () => void;
};

/** The `bun-<os>-<cpu>` name Bun's release uses for this machine, or undefined where Bun ships no build. */
export function bunHost(platform: string = process.platform, arch: string = process.arch): string | undefined {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x64" : undefined;
  return os === undefined || cpu === undefined ? undefined : `${os}-${cpu}`;
}

/** `bun --version` of a binary, or undefined when it does not run here. */
export function bunVersionOf(path: string): string | undefined {
  try {
    const run = Bun.spawnSync([path, "--version"], { stdout: "pipe", stderr: "pipe" });
    const version = run.stdout.toString().trim();
    return run.exitCode === 0 && version !== "" ? version : undefined;
  } catch {
    return undefined;
  }
}

/** The Bun running this CLI when it is a plain `bun`; the compiled `sproutboat` executable runs no other script. */
export function cliRuntime(): { path: string; version: string } | undefined {
  if (import.meta.url.includes("/$bunfs/") || process.versions.bun === undefined) return undefined;
  return { path: process.execPath, version: process.versions.bun };
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The one file named `name` in a zip archive (stored or deflated), read from the central directory. */
export function unzipEntry(zip: Uint8Array, name: string): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = -1;
  for (let at = zip.byteLength - 22; at >= Math.max(0, zip.byteLength - 65_557); at--)
    if (view.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  if (end < 0) throw new Error("not a zip archive");
  const entries = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < entries; i++) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error("a broken zip central directory");
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extra = view.getUint16(at + 30, true);
    const comment = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const entry = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    if (entry === name) {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = zip.subarray(start, start + compressed);
      if (method === 0) return data;
      if (method === 8) return new Uint8Array(inflateRawSync(data));
      throw new Error(`${name} uses zip method ${method}`);
    }
    at += 46 + nameLength + extra + comment;
  }
  throw new Error(`the archive has no ${name}`);
}

async function download(
  version: string,
  host: string,
  options: ResolveKitBunOptions,
): Promise<{ path: string; source: "cache" | "download" }> {
  const expected = (options.pins ?? KIT_BUN_SHA256).get(`${version}/${host}`);
  const dir = resolve(options.cacheRoot, `bun-${version}-${host}`);
  const bin = join(dir, "bun");
  const versionOf = options.versionOf ?? bunVersionOf;
  if (existsSync(join(dir, ".complete")) && versionOf(bin) === version) return { path: bin, source: "cache" };
  if (expected === undefined)
    throw new Error(
      `the kit needs Bun ${version}, which this CLI cannot download for ${host}: put it on PATH, or set ${KIT_BUN_ENV} to it`,
    );
  const url = `${options.releaseBase ?? "https://github.com/oven-sh/bun/releases/download"}/bun-v${version}/bun-${host}.zip`;
  options.onDownload?.();
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(url);
  } catch (error) {
    throw new Error(`could not download ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`could not download ${url}: HTTP ${response.status}`);
  const zip = new Uint8Array(await response.arrayBuffer());
  const actual = sha256(zip);
  if (actual !== expected)
    throw new Error(
      `${url} does not match its pinned sha256 (expected ${expected}, got ${actual}); nothing was cached`,
    );
  const stage = `${dir}.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    await mkdir(stage, { recursive: true });
    await writeFile(join(stage, "bun"), unzipEntry(zip, `bun-${host}/bun`));
    await chmod(join(stage, "bun"), 0o755);
    const got = versionOf(join(stage, "bun"));
    if (got !== version)
      throw new Error(
        `the downloaded Bun ${version} does not run here (it answered ${got ?? "nothing"}): set ${KIT_BUN_ENV} to a Bun ${version}`,
      );
    await writeFile(join(stage, ".complete"), "");
    await rm(dir, { recursive: true, force: true });
    await rename(stage, dir);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return { path: bin, source: "download" };
}

/**
 * The Bun to run a kit on, for a generation built with Bun `version`: SPROUTBOAT_KIT_BUN as given (the operator's choice),
 * else the `bun` on PATH or the CLI's own Bun when it is exactly that version, else the pinned download in the cache.
 */
export async function resolveKitBun(version: string, options: ResolveKitBunOptions): Promise<KitBun> {
  const env = options.env ?? process.env;
  const versionOf = options.versionOf ?? bunVersionOf;
  const given = env[KIT_BUN_ENV];
  if (given !== undefined && given !== "") {
    const got = versionOf(given);
    if (got === undefined) throw new Error(`${KIT_BUN_ENV}=${given} is not a Bun that runs here`);
    return { path: given, version: got, source: "env" };
  }
  const onPath = (options.which ?? (() => Bun.which("bun")))();
  if (onPath !== null && versionOf(onPath) === version) return { path: onPath, version, source: "path" };
  const runtime = "runtime" in options ? options.runtime : cliRuntime();
  if (runtime !== undefined && runtime.version === version) return { path: runtime.path, version, source: "runtime" };
  const host = options.host ?? bunHost();
  if (host === undefined)
    throw new Error(`the kit needs Bun ${version}, and Bun has no build for ${process.platform}-${process.arch}`);
  const pinned = await download(version, host, options);
  return { ...pinned, version };
}
