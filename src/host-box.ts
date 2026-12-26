/**
 * What `deploy --host` asks of a box, as typed operations. `sshBox` runs them as the scripts in host-scripts.ts over a
 * transport; the tests of the deploy logic use an in-memory box with the same shape.
 */
import { isBoolean, isSafeInteger, isString, jsonObject, parseJsonValue, type JsonValue } from "./json";
import {
  ABANDON,
  APP_STATE,
  APPS,
  BUILD_ON_BOX,
  CLEAN_BUILD,
  LOCK,
  PROBE,
  READ_BUILD_JSON,
  RELEASE_RE,
  RELOAD,
  REMOVE_RELEASES,
  REQUEST,
  SET_OWNER,
  STAGE_BUILD,
  SWITCH,
  UPLOAD,
} from "./host-scripts";
import { readStamp, type DeployStamp, type ReleaseRecord } from "./host-stamp";
import type { Transport } from "./host-ssh";

export class HostError extends Error {}

/** The build failed: the short reason that goes on the `✗ built` line, the lines that explain it, and the exit code (2 when the kit refused the module). */
export class BuildFailed extends Error {
  constructor(
    readonly head: string,
    readonly details: readonly string[] = [],
    readonly exitCode = 1,
  ) {
    super(head);
  }
}

/** A failure that was already printed as status lines: the caller only exits with this code. */
export class Reported extends Error {
  constructor(readonly exitCode = 1) {
    super("reported");
  }
}

export type BoxInfo = {
  system: string;
  installed: boolean;
  version?: string;
  apps?: string;
  state?: string;
  /** Where a request to the daemon goes: the loopback address and the port it listens on. */
  listen?: { host: string; port: number };
  /** The daemon answers `POST /reload/ID` (the release after 2026.12.10.2 does). */
  reloadOfOne: boolean;
  daemonUp: boolean;
  missingTools: string[];
  /** The sproutd binary the service runs, and the folder `sproutd build` stages projects in (a sibling of the install). */
  bin?: string;
  buildRoot?: string;
  /** Bun and the compile kit are in the install (a serve-only install, `--no-bun`, has neither). */
  compiler: boolean;
  systemdRun: boolean;
  /** The kit's Zig is in the box's cache: a first build downloads it when it is not. */
  kitCached: boolean;
  /** MemAvailable, and the lowest `memory.max` on the user's cgroup path, in MiB. */
  memAvailableMiB?: number;
  memLimitMiB?: number;
};

export type AppState = {
  exists: boolean;
  owner?: string;
  /** The release id `current` points at, when it is a link to one. */
  current?: string;
  currentIsDirectory: boolean;
  /** What `current` is when it is not a link to a release this CLI names: the link's target, or "a file". */
  currentOther?: string;
  releases: string[];
  /** Up to 6 names in releases/ that are not this CLI's. */
  releasesOther: string[];
  /** `releases` is there and cannot be listed. */
  releasesUnreadable: boolean;
  /** Files in the app folder that no tool of ours wrote (a flat layout, for one). */
  foreign: boolean;
  /** Names (never values) in secrets.env and .dev.vars. */
  secrets: string[];
};

/** What one run made in an app folder, which is all `abandon` may remove. */
export type Made = {
  folder: boolean;
  releases: boolean;
  lock: boolean;
  release?: string;
  /** Set when the run wrote the owner marker; `previous` is the line it replaced. */
  owner?: { previous?: string };
};

export type ReloadResult = "deployed" | "unchanged" | "refused" | "rolled_back";

/**
 * Something the deploy did not get that does not make it fail. The daemon (sproutd after 2026.12.14) sends `warnings` on a reload row;
 * today one kind exists, `port`: the app's own listen port (`dev.port`) was refused, and the app serves by hostname without it.
 * `reason` is the daemon's, without its lead: "held by app \"a\"; app \"b\" cannot have it".
 */
export type ReloadWarning = { kind: string; port?: number; reason: string };

export type ReloadRow = {
  id: string;
  version?: string;
  result: ReloadResult;
  reason?: string;
  /** Left out when the daemon sent none, and by a daemon that does not know the field. */
  warnings?: ReloadWarning[];
};

export type AppRow = {
  id: string;
  version?: string;
  probation: boolean;
  hosts: string[];
  rolledBackAt?: number;
  rolledBackVersion?: string;
  rolledBackReason?: string;
};

export type TarSource = {
  /** The folder the files are taken from: what `build --target sproutd` wrote, or the staged project of a build on the box. */
  buildDir: string;
  /** The files taken from it: module.so, the wrangler file, build.json (or the wrangler file and dist/ of a staged project). */
  files: string[];
  /** Folders taken from the project, at the same relative path (the assets directory). */
  project?: { dir: string; paths: string[] };
  /** The kept bundle folder (`.sproutboat/bundle`), taken from the staged project at the same relative path. */
  bundle?: { dir: string; paths: string[] };
};

export type UploadSource = TarSource & {
  moduleSha: string;
  /** The sha256 the kept bundle must have on the box; unset when the release keeps none (an assets-only project). */
  bundleSha?: string;
  /** The record the build.json of these files carries (a build here writes it before the copy). */
  stamp?: ReleaseRecord;
};

/** What a compile on the box answered: a release in place, or why there is none. `log` is the tail of sproutd's output. */
export type CompileResult =
  | { status: "built"; sha: string; log: string[]; record?: "failed" | "partial" }
  | { status: "busy" }
  | { status: "no_scope"; log: string[] }
  | { status: "no_module"; log: string[] }
  | { status: "changed"; log: string[] }
  | { status: "bundle_changed"; log: string[] }
  | { status: "failed"; code: number; log: string[] };

export type CompileInput = {
  name: string;
  release: string;
  /** The staged project folder on the box. */
  dir: string;
  capMiB: number;
  /** Folders of the project that go into the release as they are. */
  assets: string[];
  /** Goes into the release's build.json, under `deploy`, after the build; the box adds the sproutd version and ABI of its kit. */
  stamp?: ReleaseRecord;
  /** The sha256 of the staged bundle: the copy the release keeps is checked against it. */
  bundleSha?: string;
};

export interface Box {
  probe(): Promise<BoxInfo>;
  /** Holds the app's lock (making its folder when it is new) until `release()`, or until this process dies. */
  lock(name: string): Promise<{ made: Made; release(): Promise<void> }>;
  appState(name: string): Promise<AppState>;
  upload(name: string, release: string, source: UploadSource): Promise<void>;
  /** Sends the project to the build folder of the box; answers the folder. */
  stage(name: string, release: string, source: TarSource): Promise<string>;
  /** `sproutd build` on the box into releases/<release>, under the box-wide build lock and a memory cap. */
  compile(input: CompileInput): Promise<CompileResult>;
  /** Removes the build folder of the app. */
  cleanBuild(name: string): Promise<void>;
  /** The commit and time a release was deployed with (its build.json); undefined for a release that has none. */
  releaseStamp(name: string, release: string): Promise<DeployStamp | undefined>;
  setOwner(name: string, owner: string): Promise<void>;
  /** Points `current` at the release; answers the release it pointed at before, when there was one. */
  switchTo(name: string, release: string): Promise<string | undefined>;
  reload(name: string): Promise<ReloadRow>;
  apps(): Promise<AppRow[]>;
  /** One GET to the daemon on loopback, routed by Host: the status code, 0 when nothing answered. */
  request(host: string, path: string): Promise<number>;
  removeReleases(name: string, ids: string[]): Promise<void>;
  /** Removes what this run made; answers whether the app folder is gone. */
  abandon(name: string, made: Made): Promise<boolean>;
  close(): Promise<void>;
}

function keyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) values.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  return values;
}

const list = (value: string | undefined): string[] => (value ?? "").split(",").filter((entry) => entry !== "");

function json(text: string | undefined): JsonValue | undefined {
  try {
    return text === undefined || text === "" ? undefined : parseJsonValue(text);
  } catch {
    return undefined;
  }
}

/** `127.0.0.1:8787`, `*:8787`, `0.0.0.0:80` or `[::1]:8787`: a loopback address a request can go to. */
export function loopbackOf(listen: string | undefined): { host: string; port: number } | undefined {
  const match = /^(.*):(\d{1,5})$/.exec(listen ?? "");
  if (match === null) return undefined;
  const bound = match[1]!.replace(/^\[|\]$/g, "");
  return {
    host: bound === "::1" ? "[::1]" : "127.0.0.1",
    port: Number(match[2]),
  };
}

/** A size the probe printed, in MiB; undefined when it printed none. `unit` is how many of its units make a MiB. */
function mebibytes(value: string | undefined, unit: number): number | undefined {
  const number = Number(value);
  return value === undefined || value === "" || !Number.isFinite(number) ? undefined : Math.floor(number / unit);
}

export function parseProbe(text: string): BoxInfo {
  const found = keyValues(text);
  const system = found.get("uname") ?? "unknown";
  const info: BoxInfo = {
    system,
    installed: found.get("installed") === "1",
    reloadOfOne: false,
    daemonUp: false,
    missingTools: ["curl", "flock", "tar", "sha256sum"].filter((tool) => found.get(`has_${tool}`) === "0"),
    compiler: false,
    systemdRun: false,
    kitCached: false,
  };
  if (!info.installed) return info;
  info.version = found.get("version") || undefined;
  info.apps = found.get("apps") || undefined;
  info.state = found.get("state") || undefined;
  info.bin = found.get("bin") || undefined;
  info.buildRoot = found.get("build_root") || undefined;
  info.compiler = found.get("compiler") === "1";
  info.systemdRun = found.get("systemd_run") === "1";
  info.kitCached = found.get("kit_cache") === "1";
  info.memAvailableMiB = mebibytes(found.get("mem_available_kib"), 1024);
  info.memLimitMiB = mebibytes(found.get("mem_max"), 1024 * 1024);
  const status = json(found.get("status_body"));
  const object = status === undefined ? undefined : jsonObject(status);
  info.daemonUp = found.get("status_code") === "200" && object !== undefined;
  const targets = object?.targets;
  if (Array.isArray(targets) && isString(targets[0])) info.apps = targets[0];
  if (object !== undefined && isString(object.state)) info.state = object.state;
  info.listen = loopbackOf(isString(object?.listen) ? object.listen : found.get("listen"));
  const reloadBody = found.get("reload_body") ?? "";
  info.reloadOfOne = info.daemonUp && !reloadBody.includes("no such route") && found.get("reload_code") !== "";
  return info;
}

export function parseAppState(text: string): AppState {
  const found = keyValues(text);
  const target = found.get("current");
  const id = /^releases\/([^/]+)$/.exec(target ?? "")?.[1];
  const current = id !== undefined && RELEASE_RE.test(id) ? id : undefined;
  return {
    exists: found.get("exists") === "1",
    owner: found.get("owner") || undefined,
    current,
    currentIsDirectory: found.get("current_is_directory") === "1",
    currentOther: found.get("current_is_file") === "1" ? "a file" : current === undefined ? target : undefined,
    releases: list(found.get("releases")).filter((release) => RELEASE_RE.test(release)),
    releasesOther: list(found.get("releases_other")),
    releasesUnreadable: found.get("releases_unreadable") === "1",
    foreign: found.get("other") === "1",
    secrets: list(found.get("secrets")),
  };
}

const optionalString = (value: JsonValue | undefined): string | undefined => (isString(value) ? value : undefined);

/** The warnings of a reload row: the entries with a kind and a reason; anything else in the list is skipped. */
function parseWarnings(value: JsonValue | undefined): ReloadWarning[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const warnings: ReloadWarning[] = [];
  for (const entry of value) {
    const object = jsonObject(entry);
    const kind = optionalString(object?.kind);
    const reason = optionalString(object?.reason);
    if (kind === undefined || reason === undefined) continue;
    const port = object?.port;
    warnings.push(isSafeInteger(port) ? { kind, port, reason } : { kind, reason });
  }
  return warnings.length > 0 ? warnings : undefined;
}

export function parseReloadRow(text: string): ReloadRow {
  const found = keyValues(text);
  const body = json(found.get("body"));
  const row = body === undefined ? undefined : jsonObject(body);
  const result = row?.result;
  if (result === "deployed" || result === "unchanged" || result === "refused" || result === "rolled_back")
    return {
      id: optionalString(row?.id) ?? "",
      version: optionalString(row?.version),
      result,
      reason: optionalString(row?.reason),
      warnings: parseWarnings(row?.warnings),
    };
  const code = found.get("code") ?? "";
  const why = optionalString(row?.error) ?? found.get("body") ?? "";
  throw new HostError(`the daemon did not answer the reload with a result (HTTP ${code || "none"}): ${why}`);
}

export function parseApps(text: string): AppRow[] {
  const found = keyValues(text);
  const body = json(found.get("body"));
  if (!Array.isArray(body))
    throw new HostError(`the daemon's app list was not JSON (HTTP ${found.get("code") ?? "none"})`);
  const rows: AppRow[] = [];
  for (const entry of body) {
    const row = jsonObject(entry);
    if (row === undefined || !isString(row.id)) continue;
    const at = row.rolledBackAt;
    rows.push({
      id: row.id,
      version: optionalString(row.version),
      probation: isBoolean(row.probation) && row.probation,
      hosts: Array.isArray(row.hosts) ? row.hosts.filter(isString) : [],
      rolledBackAt: isSafeInteger(at) ? at : undefined,
      rolledBackVersion: optionalString(row.rolledBackVersion),
      rolledBackReason: optionalString(row.rolledBackReason),
    });
  }
  return rows;
}

export function parseCompile(text: string): CompileResult {
  const log = text
    .split("\n")
    .filter((line) => line.startsWith("log="))
    .map((line) => line.slice(4));
  const found = keyValues(text);
  const code = Number(found.get("exit"));
  switch (found.get("build")) {
    case "ok": {
      const record = found.get("stamp");
      const built = { status: "built" as const, sha: found.get("sha") ?? "", log };
      return record === "failed" || record === "partial" ? { ...built, record } : built;
    }
    case "busy":
      return { status: "busy" };
    case "noscope":
      return { status: "no_scope", log };
    case "nomodule":
      return { status: "no_module", log };
    case "changed":
      return { status: "changed", log };
    case "bundlechanged":
      return { status: "bundle_changed", log };
    case "failed":
      return { status: "failed", code: Number.isInteger(code) ? code : 1, log };
    default:
      throw new HostError(`the build script on the box answered nothing readable: ${text.trim().slice(-300)}`);
  }
}

async function checked(transport: Transport, script: string, args: string[], what: string, options = {}) {
  const run = await transport.run(script, args, options);
  if (run.code !== 0)
    throw new HostError(
      `${what} failed on the box (exit ${run.code})${run.stderr.trim() === "" ? "" : `: ${run.stderr.trim()}`}`,
    );
  return run.stdout;
}

export type TarStream = (source: TarSource) => {
  stream: ReadableStream<Uint8Array>;
  done: () => Promise<void>;
};

/** A `tar` of the build's files (and the project's assets), streamed from the local `tar` binary. */
export const localTar: TarStream = (source) => {
  const args = ["tar", "-cf", "-", "-C", source.buildDir, ...source.files];
  if (source.project !== undefined) args.push("-C", source.project.dir, ...source.project.paths);
  if (source.bundle !== undefined) args.push("-C", source.bundle.dir, ...source.bundle.paths);
  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return {
    stream: proc.stdout,
    async done() {
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) throw new HostError(`tar of the build failed (exit ${code}): ${stderr.trim()}`);
    },
  };
};

export function sshBox(transport: Transport, tar: TarStream = localTar): Box {
  let info: BoxInfo | undefined;
  const dirs = () => {
    if (info?.apps === undefined || info.state === undefined) throw new HostError("probe the box before using it");
    return { apps: info.apps, state: info.state };
  };
  return {
    async probe() {
      const run = await transport.run(PROBE);
      if (run.code !== 0)
        throw new HostError(
          `could not inspect the box (exit ${run.code})${run.stderr.trim() === "" ? "" : `: ${run.stderr.trim()}`}`,
        );
      info = parseProbe(run.stdout);
      return info;
    },
    async lock(name) {
      const held = await transport.hold(LOCK, [dirs().apps, name]);
      if (!held.line.startsWith("HELD")) {
        await held.release();
        throw new HostError(
          held.line === "BUSY"
            ? `another deploy of ${name} is running on this box (it holds ${dirs().apps}/${name}/.deploy.lock); try again when it ends`
            : `could not take the lock of ${name} on the box: ${held.line}`,
        );
      }
      const made = held.line.split(" ");
      return {
        made: { folder: made.includes("folder"), releases: made.includes("releases"), lock: made.includes("lock") },
        release: held.release,
      };
    },
    async appState(name) {
      return parseAppState(await checked(transport, APP_STATE, [dirs().apps, name], "reading the app folder"));
    },
    async upload(name, release, source) {
      const sent = tar(source);
      const run = await transport.run(UPLOAD, [dirs().apps, name, release, source.moduleSha, source.bundleSha ?? ""], {
        stdin: sent.stream,
      });
      await sent.done();
      if (run.code !== 0) throw new HostError(`the upload failed on the box (exit ${run.code}): ${run.stderr.trim()}`);
    },
    async stage(name, release, source) {
      if (info?.buildRoot === undefined) throw new HostError("the box did not say where it builds");
      const sent = tar(source);
      const run = await transport.run(STAGE_BUILD, [info.buildRoot, name, release], { stdin: sent.stream });
      await sent.done();
      if (run.code !== 0)
        throw new HostError(`sending the project failed on the box (exit ${run.code}): ${run.stderr.trim()}`);
      const dir = keyValues(run.stdout).get("dir");
      if (dir === undefined) throw new HostError("the box did not say where it unpacked the project");
      return dir;
    },
    async compile(input) {
      if (info?.buildRoot === undefined || info.bin === undefined)
        throw new HostError("probe the box before building on it");
      const args = [
        dirs().apps,
        input.name,
        input.release,
        input.dir,
        info.bin,
        String(input.capMiB),
        info.buildRoot,
        input.stamp === undefined ? "" : JSON.stringify(input.stamp),
        info.bin.replace(/\/daemon\/bin\/sproutd$/, "/bun/bun"),
        info.bin.replace(/\/daemon\/bin\/sproutd$/, "/kit/manifest.json"),
        input.bundleSha ?? "",
        ...input.assets,
      ];
      const run = await transport.run(BUILD_ON_BOX, args);
      if (run.code !== 0)
        throw new HostError(`the build script failed on the box (exit ${run.code}): ${run.stderr.trim()}`);
      return parseCompile(run.stdout);
    },
    async cleanBuild(name) {
      if (info?.buildRoot !== undefined)
        await checked(transport, CLEAN_BUILD, [info.buildRoot, name], "cleaning the build folder");
    },
    async releaseStamp(name, release) {
      const run = await transport.run(READ_BUILD_JSON, [dirs().apps, name, release]);
      return run.code === 0 ? readStamp(run.stdout) : undefined;
    },
    async setOwner(name, owner) {
      await checked(transport, SET_OWNER, [dirs().apps, name, owner], "writing the owner marker");
    },
    async switchTo(name, release) {
      const found = keyValues(await checked(transport, SWITCH, [dirs().apps, name, release], "switching current"));
      return /^releases\/([^/]+)$/.exec(found.get("previous") ?? "")?.[1];
    },
    async reload(name) {
      return parseReloadRow(await checked(transport, RELOAD, [dirs().state, name], "the reload"));
    },
    async apps() {
      return parseApps(await checked(transport, APPS, [dirs().state], "reading the app list"));
    },
    async request(host, path) {
      const where = info?.listen;
      if (where === undefined) throw new HostError("the box did not report where the daemon listens");
      const found = keyValues(
        await checked(transport, REQUEST, [where.host, String(where.port), host, path], "the probe request"),
      );
      return Number(found.get("status")) || 0;
    },
    async removeReleases(name, ids) {
      if (ids.length > 0)
        await checked(transport, REMOVE_RELEASES, [dirs().apps, name, ...ids], "removing old releases");
    },
    async abandon(name, made) {
      const flag = (value: boolean) => (value ? "1" : "0");
      const args = [dirs().apps, name, made.release ?? "", flag(made.folder), flag(made.releases), flag(made.lock)];
      args.push(flag(made.owner !== undefined), made.owner?.previous ?? "");
      const found = keyValues(await checked(transport, ABANDON, args, "removing what this run made"));
      return found.get("folder") === "removed";
    },
    close: () => transport.close(),
  };
}
