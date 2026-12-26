/**
 * An in-memory box for the tests of `deploy --host`: the same `Box` the CLI talks to, with a small model of the daemon
 * (reload rows, probation after a deploy, the rollback a failing build gets) so the verdict logic runs as it does on a server.
 */
import {
  HostError,
  type AppRow,
  type AppState,
  type Box,
  type BoxInfo,
  type CompileInput,
  type CompileResult,
  type Made,
  type ReloadRow,
  type TarSource,
  type UploadSource,
} from "./host-box";
import type { HostClock } from "./host-deploy";
import type { DeployStamp, ReleaseRecord } from "./host-stamp";

/** `port`: a good build whose own listen port the daemon refused (a warning on the row, the module is deployed). */
export type FakeBuild = "good" | "broken" | "refused" | "assets" | "services" | "port";

/** The warning sproutd sends for `dev.port` held by another app. */
export const PORT_WARNING = {
  kind: "port",
  port: 8788,
  reason: 'held by app "api"; app "app" cannot have it',
} as const;

export const GOOD_INFO: BoxInfo = {
  system: "Linux x86_64",
  installed: true,
  version: "2026.12.20",
  apps: "/home/u/.local/share/sproutd/apps",
  state: "/home/u/.local/share/sproutd/state",
  listen: { host: "127.0.0.1", port: 8787 },
  reloadOfOne: true,
  daemonUp: true,
  missingTools: [],
  bin: "/home/u/.local/share/sproutd/current/daemon/bin/sproutd",
  buildRoot: "/home/u/.local/share/sproutd/builds",
  compiler: true,
  systemdRun: true,
  kitCached: true,
  memAvailableMiB: 6000,
  memLimitMiB: 7400,
};

export class FakeBox implements Box {
  calls: string[] = [];
  info: BoxInfo = { ...GOOD_INFO };
  exists = false;
  owner: string | undefined;
  foreign = false;
  currentIsDirectory = false;
  currentOther: string | undefined;
  releasesOther: string[] = [];
  releasesUnreadable = false;
  /** What each `abandon` was told the run had made. */
  abandoned: Made[] = [];
  /** Runs inside an upload, to play another tool writing to the folder meanwhile. */
  onUpload: (() => void) | undefined;
  secrets: string[] = [];
  releases = new Map<string, FakeBuild>();
  /** The `deploy` stamp in each release's build.json: what a build put there, or what a test planted. */
  stamps = new Map<string, DeployStamp | ReleaseRecord>();
  current: string | undefined;
  /** What the next upload will hold, set by the test (the build step). */
  nextBuild: FakeBuild = "good";
  /** The daemon's side. */
  serving: string | undefined;
  probation = false;
  rolledBack: { version: string; reason: string } | undefined;
  hosts: string[] = [];
  requests: Array<{ host: string; path: string }> = [];
  failuresSeen = 0;
  requestsSeen = 0;
  locks = 0;
  openLocks = 0;
  uploads: UploadSource[] = [];
  staged: TarSource[] = [];
  compiles: CompileInput[] = [];
  /** What the next compile answers; unset, it builds the release as `nextBuild` says. */
  nextCompile: CompileResult | undefined;
  failOn: string | undefined;

  private version = (release: string) => `v-${release}`;

  private note(call: string) {
    this.calls.push(call);
    if (this.failOn === call) throw new HostError(`${call} failed (injected)`);
  }

  async probe() {
    this.note("probe");
    return this.info;
  }

  async lock() {
    this.note("lock");
    this.locks += 1;
    this.openLocks += 1;
    const made = { folder: !this.exists, releases: this.releases.size === 0, lock: !this.exists };
    this.exists = true;
    return {
      made,
      release: async () => {
        this.openLocks -= 1;
      },
    };
  }

  async appState(): Promise<AppState> {
    this.note("appState");
    return {
      exists: this.exists,
      owner: this.owner,
      current: this.current,
      currentIsDirectory: this.currentIsDirectory,
      currentOther: this.currentOther,
      releases: [...this.releases.keys()].sort(),
      releasesOther: this.releasesOther,
      releasesUnreadable: this.releasesUnreadable,
      foreign: this.foreign,
      secrets: this.secrets,
    };
  }

  async upload(_name: string, release: string, source: UploadSource) {
    this.note("upload");
    this.onUpload?.();
    this.uploads.push(source);
    this.releases.set(release, this.nextBuild);
    if (source.stamp !== undefined) this.stamps.set(release, source.stamp);
  }

  async stage(_name: string, _release: string, source: TarSource) {
    this.note("stage");
    this.staged.push(source);
    return "/home/u/.local/share/sproutd/builds/app/ts/app";
  }

  async compile(input: CompileInput): Promise<CompileResult> {
    this.note("compile");
    this.compiles.push(input);
    const answer = this.nextCompile ?? {
      status: "built" as const,
      sha: "cd".repeat(32),
      log: [],
    };
    if (answer.status === "built") {
      this.releases.set(input.release, this.nextBuild);
      if (input.stamp !== undefined) this.stamps.set(input.release, input.stamp);
    }
    return answer;
  }

  async releaseStamp(_name: string, release: string) {
    this.note("releaseStamp");
    return this.stamps.get(release);
  }

  async cleanBuild() {
    this.note("cleanBuild");
  }

  async setOwner(_name: string, owner: string) {
    this.note("setOwner");
    this.owner = owner;
  }

  async switchTo(_name: string, release: string) {
    this.note(`switchTo ${release}`);
    if (!this.releases.has(release)) throw new HostError(`no release ${release}`);
    const previous = this.current;
    this.current = release;
    return previous;
  }

  async reload(): Promise<ReloadRow> {
    this.note("reload");
    const kind = this.current === undefined ? undefined : this.releases.get(this.current);
    if (kind === undefined) return { id: "app", result: "refused", reason: "no module.so" };
    if (kind === "refused")
      return {
        id: "app",
        version: this.serving && this.version(this.serving),
        result: "refused",
        reason: "the module did not load: abi_rejected",
      };
    // The daemon's own words for an app with `assets` on a service started without --experimental (sproutd 2026.12.14).
    if (kind === "assets")
      return {
        id: "app",
        version: this.serving && this.version(this.serving),
        result: "refused",
        reason:
          "/home/user/.local/share/sproutd/apps/app/current/wrangler.jsonc: `assets` is only partly served (sproutd serves the files itself (directory, html_handling, not_found_handling, run_worker_first); _headers, _redirects, .assetsignore and base_path are not applied, and env.ASSETS reads the copy the build baked into the module): start `sproutd serve --experimental` to use it",
      };
    if (kind === "services")
      return {
        id: "app",
        version: this.serving && this.version(this.serving),
        result: "refused",
        reason:
          "/home/user/.local/share/sproutd/apps/app/current/wrangler.jsonc: `services` is only partly served (a service binding reaches an app on this daemon only): start `sproutd serve --experimental` to use it",
      };
    const warnings = kind === "port" ? [PORT_WARNING] : undefined;
    if (this.serving === this.current)
      return {
        id: "app",
        version: this.version(this.current!),
        result: "unchanged",
        warnings,
      };
    this.probation = this.serving !== undefined;
    this.serving = this.current;
    this.rolledBack = undefined;
    this.failuresSeen = 0;
    this.requestsSeen = 0;
    return {
      id: "app",
      version: this.version(this.current!),
      result: "deployed",
      warnings,
    };
  }

  async apps(): Promise<AppRow[]> {
    this.calls.push("apps");
    if (this.serving === undefined) return [];
    return [
      {
        id: "app",
        version: this.version(this.serving),
        probation: this.probation,
        hosts: this.hosts,
        rolledBackAt: this.rolledBack ? 1 : undefined,
        rolledBackVersion: this.rolledBack?.version,
        rolledBackReason: this.rolledBack?.reason,
      },
    ];
  }

  /** The daemon's probation: 3 failures among the first 5 requests rolls the version back to the one before it. */
  async request(host: string, path: string) {
    this.calls.push("request");
    this.requests.push({ host, path });
    const kind = this.serving === undefined ? undefined : this.releases.get(this.serving);
    const failed = kind === "broken";
    this.requestsSeen += 1;
    if (failed) this.failuresSeen += 1;
    if (failed && this.probation && this.failuresSeen >= 3 && this.requestsSeen <= 5) {
      const bad = this.serving!;
      const earlier = [...this.releases.keys()].sort().filter((id) => id < bad && this.releases.get(id) !== "broken");
      this.rolledBack = {
        version: this.version(bad),
        reason: "3 of the first 3 requests failed, 0 s after the deploy",
      };
      this.serving = earlier.at(-1);
      this.probation = false;
    }
    return failed ? 500 : 200;
  }

  async removeReleases(_name: string, ids: string[]) {
    this.calls.push(`removeReleases ${ids.join(",")}`);
    for (const id of ids) this.releases.delete(id);
  }

  async abandon(_name: string, made: Made) {
    this.calls.push("abandon");
    this.abandoned.push(made);
    if (made.release !== undefined) {
      this.releases.delete(made.release);
      if (this.current === made.release) this.current = undefined;
    }
    if (made.owner !== undefined && this.owner === "cli") this.owner = made.owner.previous;
    const left = this.releases.size > 0 || this.current !== undefined || this.foreign || this.secrets.length > 0;
    const gone = made.folder && !left && this.owner === undefined;
    if (gone) this.exists = false;
    return gone;
  }

  async close() {
    this.calls.push("close");
  }
}

/** A clock the test owns: `sleep` moves it, so the watch loop ends without waiting. */
export function fakeClock(start = Date.parse("2026-12-13T10:00:00Z")): HostClock & { at(): number } {
  let at = start;
  return {
    now: () => new Date(at),
    sleep: async (ms) => {
      at += ms;
    },
    at: () => at,
  };
}

/** What the probe prints on a working install with the compiler: the output of a real box (sproutd 2026.12.14; the version line is older here). */
export const PROBE_OUTPUT = `uname=Linux x86_64
has_curl=1
has_flock=1
has_tar=1
has_sha256sum=1
installed=1
bin=/home/user/.local/share/sproutd/current/daemon/bin/sproutd
apps=/home/user/.local/share/sproutd/apps
state=/home/user/.local/share/sproutd/state
listen=127.0.0.1:8787
version=2026.12.13.1
compiler=1
build_root=/home/user/.local/share/sproutd/builds
systemd_run=1
kit_cache=0
mem_available_kib=7091336
mem_max=7783579648
status_code=200
status_body={"ok":true,"pid":15817,"daemon":15827,"uptime_s":26,"listen":"127.0.0.1:8787","state":"/home/user/.local/share/sproutd/state","isolation":"isolation shared-uid","targets":["/home/user/.local/share/sproutd/apps"],"apps":0,"awake":0}
reload_code=404
reload_body={"ok":false,"id":"sproutboat-probe-none","error":"no app with this id in the folders sproutd serve watches"}
`;

/** An `ssh` that answers from a table and records its arguments, so the transport is tested without a server. */
export const FAKE_SSH = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const here = import.meta.dir + "/..";
const LOG = here + "/ssh.log";
appendFileSync(LOG, JSON.stringify(argv) + "\\n");
if (argv.includes("-M") || argv.includes("-O")) process.exit(0);
const command = argv[argv.length - 1];
const table = JSON.parse(readFileSync(here + "/table.json", "utf8"));
const hit = table.find((entry) => command.includes(entry.match));
if (!hit) { console.error("no canned answer for: " + command.slice(0, 80)); process.exit(97); }
if (hit.hold) {
  process.stdout.write(hit.stdout);
  await new Promise((done) => { process.stdin.on("end", done); process.stdin.resume(); });
  appendFileSync(LOG, JSON.stringify(["released"]) + "\\n");
  process.exit(0);
}
if (hit.saveStdin) writeFileSync(hit.saveStdin, new Uint8Array(await Bun.stdin.bytes()));
process.stdout.write(hit.stdout ?? "");
process.stderr.write(hit.stderr ?? "");
process.exit(hit.code ?? 0);
`;
