/**
 * What `deploy --host` asks of a box, as typed operations. `sshBox` runs them as the scripts in host-scripts.ts over a
 * transport; the tests of the deploy logic use an in-memory box with the same shape.
 */
import { isBoolean, isSafeInteger, isString, jsonObject, parseJsonValue, type JsonValue } from "./json";
import {
  ABANDON,
  APP_STATE,
  APPS,
  LOCK,
  PROBE,
  RELEASE_RE,
  RELOAD,
  REMOVE_RELEASES,
  REQUEST,
  SET_OWNER,
  SWITCH,
  UPLOAD,
} from "./host-scripts";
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
};

export type AppState = {
  exists: boolean;
  owner?: string;
  /** The release id `current` points at, when it is a link to one. */
  current?: string;
  currentIsDirectory: boolean;
  releases: string[];
  /** Files in the app folder that no tool of ours wrote (a flat layout, for one). */
  foreign: boolean;
  /** Names (never values) in secrets.env and .dev.vars. */
  secrets: string[];
};

export type ReloadResult = "deployed" | "unchanged" | "refused" | "rolled_back";

export type ReloadRow = { id: string; version?: string; result: ReloadResult; reason?: string };

export type AppRow = {
  id: string;
  version?: string;
  probation: boolean;
  hosts: string[];
  rolledBackAt?: number;
  rolledBackVersion?: string;
  rolledBackReason?: string;
};

export type UploadSource = {
  /** The folder `build --target sproutd` wrote. */
  buildDir: string;
  /** The files taken from it: module.so, the wrangler file, build.json. */
  files: string[];
  /** Folders taken from the project, at the same relative path (the assets directory). */
  project?: { dir: string; paths: string[] };
  moduleSha: string;
};

export interface Box {
  probe(): Promise<BoxInfo>;
  /** Holds the app's lock (making its folder when it is new) until `release()`, or until this process dies. */
  lock(name: string): Promise<{ release(): Promise<void> }>;
  appState(name: string): Promise<AppState>;
  upload(name: string, release: string, source: UploadSource): Promise<void>;
  setOwner(name: string, owner: string): Promise<void>;
  /** Points `current` at the release; answers the release it pointed at before, when there was one. */
  switchTo(name: string, release: string): Promise<string | undefined>;
  reload(name: string): Promise<ReloadRow>;
  apps(): Promise<AppRow[]>;
  /** One GET to the daemon on loopback, routed by Host: the status code, 0 when nothing answered. */
  request(host: string, path: string): Promise<number>;
  removeReleases(name: string, ids: string[]): Promise<void>;
  abandon(name: string): Promise<void>;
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
  return { host: bound === "::1" ? "[::1]" : "127.0.0.1", port: Number(match[2]) };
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
  };
  if (!info.installed) return info;
  info.version = found.get("version") || undefined;
  info.apps = found.get("apps") || undefined;
  info.state = found.get("state") || undefined;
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
  const current = /^releases\/([^/]+)$/.exec(found.get("current") ?? "")?.[1];
  return {
    exists: found.get("exists") === "1",
    owner: found.get("owner") || undefined,
    current: current !== undefined && RELEASE_RE.test(current) ? current : undefined,
    currentIsDirectory: found.get("current_is_directory") === "1",
    releases: list(found.get("releases")).filter((id) => RELEASE_RE.test(id)),
    foreign: found.get("other") === "1",
    secrets: list(found.get("secrets")),
  };
}

const optionalString = (value: JsonValue | undefined): string | undefined => (isString(value) ? value : undefined);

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

async function checked(transport: Transport, script: string, args: string[], what: string, options = {}) {
  const run = await transport.run(script, args, options);
  if (run.code !== 0)
    throw new HostError(
      `${what} failed on the box (exit ${run.code})${run.stderr.trim() === "" ? "" : `: ${run.stderr.trim()}`}`,
    );
  return run.stdout;
}

export type TarStream = (source: UploadSource) => { stream: ReadableStream<Uint8Array>; done: () => Promise<void> };

/** A `tar` of the build's files (and the project's assets), streamed from the local `tar` binary. */
export const localTar: TarStream = (source) => {
  const args = ["tar", "-cf", "-", "-C", source.buildDir, ...source.files];
  if (source.project !== undefined) args.push("-C", source.project.dir, ...source.project.paths);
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
      return { release: held.release };
    },
    async appState(name) {
      return parseAppState(await checked(transport, APP_STATE, [dirs().apps, name], "reading the app folder"));
    },
    async upload(name, release, source) {
      const sent = tar(source);
      const run = await transport.run(UPLOAD, [dirs().apps, name, release, source.moduleSha], { stdin: sent.stream });
      await sent.done();
      if (run.code !== 0) throw new HostError(`the upload failed on the box (exit ${run.code}): ${run.stderr.trim()}`);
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
    async abandon(name) {
      await checked(transport, ABANDON, [dirs().apps, name], "removing the empty app folder");
    },
    close: () => transport.close(),
  };
}
