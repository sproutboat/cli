/**
 * `deploy --host` and `rollback --host`: the order of a deploy to one server, written against `Box` so a test can play the
 * box. Everything that can refuse does so before a byte is copied; everything after the switch can be undone by relinking.
 */
import { existsSync } from "node:fs";
import {
  BuildFailed,
  HostError,
  Reported,
  type AppRow,
  type AppState,
  type Box,
  type BoxInfo,
  type CompileResult,
  type Made,
  type ReloadRow,
  type TarSource,
  type UploadSource,
} from "./host-box";
import { count, shortReason, type HostIo } from "./host-output";
import {
  makeStamp,
  releaseRecord,
  servingText,
  withCommit,
  type BundleRecord,
  type DeployStamp,
  type GitInfo,
} from "./host-stamp";
import { CLI_VERSION } from "./report";
import { tomlBlocker } from "./host-stage";
import { arm64Missing, boxArch, KIT_VERSION, type SproutdArch } from "./sproutd-kit";

export const KEEP_RELEASES = 5;
export const WATCH_MS = 15_000;
const SETTLE_MS = 2_000;
const PROBES = 5;
export const INSTALL_LINE = "curl -fsSL https://sproutboat.com/sproutd/install.sh | sh\n  sproutd service install";
export const OWNER = "cli";

/** What the daemon's own refusal leaves out: the unit `sproutd service install` writes has no such flag, and this tool does not edit it. */
export const EXPERIMENTAL_HINT =
  'the service on this box runs without --experimental, so this sproutd (older than 2026.12.18) serves no app with `assets`: the operator can add the flag with a systemd drop-in (deploy-host.md, "Static assets"); this tool does not change the service';

export type HostClock = { now(): Date; sleep(ms: number): Promise<void> };

export type HostOutcome = {
  status: "deployed" | "unchanged" | "rolled_back" | "failing" | "dry_run";
  release?: string;
  version?: string;
  reason?: string;
  exitCode: number;
};

/** A build on the box needs about this much memory free (a compile peaks near 1 GiB, and the daemon keeps its own). */
export const BUILD_MIN_MIB = 1536;
const BUILD_CAP_MIB = { least: 1024, most: 3072, spare: 512 };

export type BuildChoice = "box" | "local";

export type BuildPlan = {
  mode: BuildChoice;
  /** The memory cap of the compile scope, when it runs on the box. */
  capMiB?: number;
  /** Why the build is local though the box would be the default: the reason the `!` line gives. */
  why?: string;
};

const gib = (mib: number) => `${(mib / 1024).toFixed(1)} GiB`;

/** What keeps this box from compiling a project, or undefined when it can. */
export function boxBuildBlocker(info: BoxInfo): string | undefined {
  if (!info.compiler)
    return info.bin === undefined || info.buildRoot === undefined
      ? "install layout not recognised"
      : "serve-only install";
  if (info.buildRoot === undefined || info.bin === undefined) return "install layout not recognised";
  if (!info.systemdRun) return "no systemd-run on the box";
  const free = [info.memAvailableMiB, info.memLimitMiB].filter((mib): mib is number => mib !== undefined);
  if (info.memAvailableMiB === undefined) return "cannot read the box's free memory";
  const least = Math.min(...free);
  if (least < BUILD_MIN_MIB) return `${gib(least)} free, needs ${gib(BUILD_MIN_MIB)}`;
  return undefined;
}

/** Where the build runs: the box by default, local when the box cannot compile, or whichever `--build` forces. */
export function chooseBuild(
  info: BoxInfo,
  input: { build?: BuildChoice; kit?: string; localOnly?: string },
): BuildPlan {
  if (input.build === "local") return { mode: "local" };
  if (input.kit !== undefined) {
    if (input.build === "box")
      throw new HostError("--build box compiles with the kit the box has, so it cannot be combined with --kit");
    return { mode: "local" };
  }
  const why = input.localOnly ?? boxBuildBlocker(info);
  if (why === undefined) {
    const free = Math.min(info.memAvailableMiB ?? 0, info.memLimitMiB ?? Infinity);
    const capMiB = Math.min(BUILD_CAP_MIB.most, Math.max(BUILD_CAP_MIB.least, free - BUILD_CAP_MIB.spare));
    return { mode: "box", capMiB };
  }
  if (input.build === "box") throw new HostError(`--build box: this box cannot compile: ${why}`);
  return { mode: "local", why };
}

const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export function checkAppName(name: string): string {
  if (!APP_NAME.test(name) || name.includes(".."))
    throw new HostError(`"${name}" cannot be an app folder on the box: use letters, digits, dot, dash and underscore`);
  return name;
}

/**
 * The box has to be one this tool can deploy to, or the reason it is not, before any file is copied. Answers the box's
 * architecture: x86-64 and arm64 (since sproutd 2026.12.18) are deployable; 32-bit ARM and anything else are not.
 */
export function refuseBox(info: BoxInfo, host: string, needsVersion: boolean): SproutdArch {
  const arch = boxArch(info.system);
  if (arch === undefined)
    throw new HostError(`sproutd runs on Linux x86-64 and arm64 only, and ${host} is ${info.system}`);
  if (!info.installed)
    throw new HostError(`sproutd is not installed as a service on ${host}. On the box, run:\n  ${INSTALL_LINE}`);
  if (info.missingTools.length > 0)
    throw new HostError(`${host} lacks ${info.missingTools.join(", ")}, which deploy --host runs there`);
  if (info.apps === undefined || info.state === undefined)
    throw new HostError(`could not read the apps and state folders from the sproutd service unit on ${host}`);
  if (!info.daemonUp)
    throw new HostError(
      `sproutd is installed on ${host} but does not answer. On the box: systemctl --user status sproutd`,
    );
  if (!info.reloadOfOne)
    throw new HostError(
      `the sproutd on ${host}${info.version === undefined ? "" : ` (${info.version})`} cannot reload one app: deploy --host needs a release with POST /reload/ID. Upgrade it by running the installer on the box again`,
    );
  if (needsVersion && info.version === undefined)
    throw new HostError(`could not read which sproutd version ${host} runs; pass --kit <dir | version>`);
  return arch;
}

export function compareReleases(a: string, b: string): number {
  const [baseA, suffixA = "0"] = a.split(".");
  const [baseB, suffixB = "0"] = b.split(".");
  return baseA === baseB ? Number(suffixA) - Number(suffixB) : baseA! < baseB! ? -1 : 1;
}

/** `YYYYMMDDTHHMMSSZ` in UTC; a second release in the same second becomes `...Z.1`. */
export function releaseId(now: Date, existing: readonly string[]): string {
  const base = `${now.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
  if (!existing.includes(base)) return base;
  let n = 1;
  while (existing.includes(`${base}.${n}`)) n += 1;
  return `${base}.${n}`;
}

/** What `current` and releases/ hold that this CLI cannot read, in words; empty when it can read them. */
function unreadable(state: AppState): string[] {
  const found: string[] = [];
  if (state.currentIsDirectory) found.push("current is a directory, not a link");
  else if (state.currentOther === "a file") found.push("current is a file, not a link");
  else if (state.currentOther !== undefined) found.push(`current points at "${state.currentOther}"`);
  if (state.releasesUnreadable) found.push("releases is not a folder this user can list");
  // Other names beside a release this CLI reads are left alone: nothing here prunes or removes them.
  else if (state.releasesOther.length > 0 && (found.length > 0 || isNew(state))) {
    const more = state.releasesOther.length > 5 ? " and more" : "";
    found.push(`releases/ holds ${state.releasesOther.slice(0, 5).join(", ")}${more}`);
  }
  return found;
}

const isNew = (state: AppState): boolean => state.releases.length === 0 && state.current === undefined;

/** Refuses a folder laid out in a way this CLI cannot read, whatever the flags: it would take the app for a new one. */
function checkLayout(state: AppState, host: string, folder: string): void {
  const found = unreadable(state);
  if (found.length === 0) return;
  const owner = state.owner === undefined || state.owner === OWNER ? "" : `\n  .owner says: ${state.owner}`;
  throw new HostError(
    `${folder} on ${host} has a current or releases this CLI cannot read, so nothing in it was changed.\n  found: ${found.join("; ")}${owner}\n  The CLI reads a current link to releases/<UTC time>, such as releases/20261213T100000Z, and --force does not change that. Keep deploying this app with what made it, or deploy under another name (the wrangler "name"). To move it to the CLI, copy the release that serves to a folder named that way, point current at the copy, and run this again${state.owner === OWNER ? "" : " with --force"}.`,
  );
}

/** Whether the app folder is this tool's to change: its own marker, or nothing there yet. Anything else needs --force. */
export function ownerCheck(state: AppState, input: { host: string; name: string; force: boolean }): "keep" | "write" {
  if (!state.exists) return "write";
  if (state.owner === OWNER) return "keep";
  const { owner } = state;
  const here = `${input.name} on ${input.host}`;
  if (owner === undefined) {
    if (!state.foreign && state.releases.length === 0 && state.current === undefined) return "write";
    if (input.force) return "write";
    throw new HostError(
      `${here} has files in it and no record of who deployed them; --force takes it over (the CLI then manages it)`,
    );
  }
  if (input.force) return "write";
  const alchemy = /^alchemy:(.+)$/.exec(owner)?.[1];
  const who = alchemy === undefined ? `"${owner}"` : `Alchemy (${alchemy.split("/").slice(0, 2).join("/")})`;
  throw new HostError(`${here} was deployed by ${who}; use that, or --force to take it over`);
}

/** The newest KEEP releases, plus the ones `current` and the previous one point at. */
export function releasesToRemove(
  releases: readonly string[],
  keep: readonly (string | undefined)[],
  count = KEEP_RELEASES,
) {
  const sorted = [...releases].sort(compareReleases);
  const kept = new Set<string>([...sorted.slice(-count), ...keep.filter((id): id is string => id !== undefined)]);
  return sorted.filter((id) => !kept.has(id));
}

export function chooseRollbackTarget(releases: readonly string[], current: string | undefined, to?: string): string {
  const sorted = [...releases].sort(compareReleases);
  if (to !== undefined) {
    if (!sorted.includes(to))
      throw new HostError(`there is no release ${to} on the box (have: ${sorted.join(", ") || "none"})`);
    if (to === current) throw new HostError(`${to} is the release that serves already`);
    return to;
  }
  if (current === undefined) throw new HostError("this app has no current release to go back from");
  const at = sorted.indexOf(current);
  if (at < 0) throw new HostError(`current points at ${current}, which is not a release of this tool`);
  if (at === 0) throw new HostError(`${current} is the oldest release on the box; there is nothing before it`);
  return sorted[at - 1]!;
}

export const missingSecrets = (required: readonly string[], present: readonly string[]): string[] =>
  required.filter((name) => !present.includes(name));

/** `sent` and `failures` are the CLI's own probe requests; `target` is where they went. */
type Probes = { sent: number; failures: number; target?: string };

type Verdict =
  | ({ kind: "ok"; unchanged: boolean; skipped?: boolean } & Partial<Probes>)
  | ({ kind: "failing"; reason: string } & Probes)
  | { kind: "bad"; reason: string };

export type WatchInput = {
  name: string;
  probePath: string;
  wait: boolean;
  windowMs: number;
};

/** The probe address of an app from its daemon row: its first hostname, and the route's path prefix when it has one. */
export function probeTarget(app: AppRow | undefined, name: string, path: string) {
  const first = app?.hosts[0];
  if (first === undefined) return { host: `${name}.localhost`, path };
  const slash = first.indexOf("/");
  if (slash < 0) return { host: first, path };
  const prefix = first.slice(slash).replace(/\/$/, "");
  return {
    host: first.slice(0, slash),
    path: path === "/" ? `${prefix}/` : `${prefix}${path}`,
  };
}

const rolledBack = (app: AppRow | undefined, version: string | undefined): string | undefined =>
  app?.rolledBackVersion !== undefined && app.rolledBackVersion === version
    ? (app.rolledBackReason ?? "the daemon rolled it back")
    : undefined;

/**
 * The verdict on a reload row. A refused module is bad at once; a deployed one is judged by the daemon's probation, which
 * trips on 3 failures in the first 5 requests, so the CLI sends up to 5 itself and watches the app's row for the rollback.
 */
export async function judge(box: Box, clock: HostClock, row: ReloadRow, input: WatchInput): Promise<Verdict> {
  if (row.result === "unchanged") return { kind: "ok", unchanged: true };
  if (row.result !== "deployed") return { kind: "bad", reason: row.reason ?? row.result };
  if (!input.wait) return { kind: "ok", unchanged: false, skipped: true };
  const started = clock.now().getTime();
  const find = async () => (await box.apps()).find((app) => app.id === input.name);
  let app = await find();
  const target = probeTarget(app, input.name, input.probePath);
  let sent = 0;
  let failures = 0;
  let lastProbe = started;
  for (;;) {
    const why = rolledBack(app, row.version);
    if (why !== undefined) return { kind: "bad", reason: why };
    if (app?.version !== undefined && row.version !== undefined && app.version !== row.version)
      return {
        kind: "bad",
        reason: `the daemon serves ${app.version} instead of ${row.version}`,
      };
    const elapsed = clock.now().getTime() - started;
    if (sent < PROBES) {
      const code = await box.request(target.host, target.path);
      sent += 1;
      if (code === 0 || code >= 500) failures += 1;
      lastProbe = clock.now().getTime();
    } else if (!app?.probation || clock.now().getTime() - lastProbe >= SETTLE_MS || elapsed >= input.windowMs) break;
    else await clock.sleep(500);
    app = await find();
  }
  const probes = { sent, failures, target: `${target.host}${target.path}` };
  if (failures * 2 > sent)
    return {
      kind: "failing",
      reason: `${failures} of ${sent} requests to ${probes.target} failed, and the daemon had no earlier version to go back to`,
      ...probes,
    };
  return { kind: "ok", unchanged: false, ...probes };
}

/** The health check line of a verdict that kept the new version: how many of the CLI's own requests went through. */
function healthCheck(io: HostIo, verdict: Verdict & { kind: "ok" }): void {
  if (verdict.skipped) return io.step("skip", "health check", "skipped");
  if (verdict.sent === undefined || verdict.failures === undefined) return;
  const bad = verdict.failures;
  if (verdict.target !== undefined) io.detail(`probe     ${verdict.sent} requests to ${verdict.target}`);
  if (bad > 0) io.step("warn", "health check", `${bad}/${verdict.sent} requests failed`);
  else io.step("ok", "health check", `${verdict.sent}/${verdict.sent} requests ok`);
}

/**
 * What the daemon said about the deploy besides its verdict: `! port 8788 refused: held by app "a"; app "b" cannot have it`. A refused port
 * is a warning, not a failure: the module is deployed and the app answers by hostname, so the run goes on and keeps the release.
 */
function warningLines(io: HostIo, row: ReloadRow): void {
  for (const warning of row.warnings ?? []) {
    if (warning.kind === "port" && warning.port !== undefined)
      io.step("warn", `port ${warning.port} refused: ${warning.reason}`);
    else io.step("warn", warning.kind, warning.reason);
  }
}

/** The ✗ line of a verdict the daemon or the probes refused, with what the daemon said when `--verbose` is on. */
function failedCheck(io: HostIo, row: ReloadRow, reason: string): void {
  if (row.result === "refused") {
    io.step("fail", "reload", "the daemon refused the module");
    io.why(reason);
    // The daemon says "start --experimental" for `services` and `analytics_engine_datasets` too; the hint is about assets only.
    if (reason.includes("--experimental") && reason.includes("`assets`")) io.why(EXPERIMENTAL_HINT);
    return;
  }
  io.step("fail", "health check", shortReason(reason));
  if (shortReason(reason) !== reason) io.detail(`daemon    ${reason}`);
}

export type HostDeployInput = {
  host: string;
  name: string;
  force: boolean;
  dryRun: boolean;
  wait: boolean;
  windowMs?: number;
  probePath: string;
  kit?: string;
  /** Forces where the build runs; unset, the box compiles when it can and the laptop when it cannot. */
  build?: BuildChoice;
  /** A reason this project has to be built here, whatever the box can do (it is a `!` line, or an error under `--build box`). */
  localOnly?: string;
  /** The project's config is a wrangler.toml: the kit that compiles it has to be one that reads it. */
  toml?: boolean;
  /** The commit the project is at, recorded in the release; unset when it is not a git repository. */
  git?: GitInfo;
  required: readonly string[];
};

/**
 * The project as the box compiles it: the bundled handler, the wrangler file and the copy of both the release keeps, in a folder
 * `dispose` removes. `bundle` is what the release's build.json says about that copy.
 */
export type StagedProject = { source: TarSource; bundle: BundleRecord; dispose(): Promise<void> };

export type HostDeployDeps = {
  box: Box;
  io: HostIo;
  clock: HostClock;
  /** Compiles the staged project (or, with none, the project) with the kit, records the release in its build.json, says what to copy. */
  /** `arch` is the box's: the module is linked for it (an arm64 box gets the arm64 kit of that version). */
  build(kit: string, stamp: DeployStamp, arch: SproutdArch, staged: StagedProject | undefined): Promise<UploadSource>;
  /** Bundles the project and writes what the box compiles, which a local build compiles too; undefined for an assets-only project. */
  stage?(): Promise<StagedProject | undefined>;
};

/** What the folder's state alone decides, under the lock for a deploy and without one for --dry-run. */
function checkFolder(context: {
  io: HostIo;
  info: BoxInfo;
  plan: BuildPlan;
  input: HostDeployInput;
  state: AppState;
}): "keep" | "write" {
  const { io, info, plan, input, state } = context;
  checkLayout(state, input.host, `${info.apps}/${input.name}`);
  const owner = ownerCheck(state, input);
  if (owner === "write" && state.exists && state.owner !== undefined)
    io.step("warn", "takeover", `from ${state.owner}`);
  const missing = missingSecrets(input.required, state.secrets);
  const secretsFile = `${info.apps}/${input.name}/secrets.env`;
  if (missing.length > 0) {
    const message = `The following required secrets have not been set: ${missing.join(", ")}. Put NAME=value lines in ${secretsFile} on the box (mode 0600)`;
    if (!input.dryRun) throw new HostError(message);
    io.step("warn", "secrets", `missing ${missing.join(", ")}`);
    io.detail(message);
  }
  io.detail(
    `app       ${input.name}${isNew(state) ? " (new)" : ` (${count(state.releases.length, "release")}, serving ${state.current ?? "none"})`}`,
  );
  io.detail(
    plan.mode === "box"
      ? `build     on the box (${gib(info.memAvailableMiB ?? 0)} free, memory cap ${plan.capMiB} MiB)`
      : `build     locally${plan.why === undefined ? "" : ` (the box cannot compile: ${plan.why})`}`,
  );
  return owner;
}

async function relink(box: Box, name: string, back: string | undefined, io: HostIo): Promise<void> {
  if (back === undefined) return;
  await box.switchTo(name, back);
  const row = await box.reload(name);
  if (row.result !== "unchanged" && row.result !== "deployed") {
    io.step("warn", "relinked", `current is ${back} again, but the daemon answered "${row.result}"`);
    if (row.reason) io.why(row.reason);
  }
}

/** Deploys to the box: checks first, then build, copy, switch, reload, watch; undone by relinking when the verdict is bad. */
export async function deployToHost(input: HostDeployInput, deps: HostDeployDeps): Promise<HostOutcome> {
  const { box, io, clock } = deps;
  checkAppName(input.name);
  const info = await box.probe();
  const arch = refuseBox(info, input.host, false);
  const plan = chooseBuild(info, input);
  const unreadable = input.toml
    ? tomlBlocker(plan.mode === "local" ? (input.kit ?? info.version) : info.version)
    : undefined;
  if (unreadable !== undefined) throw new HostError(unreadable);
  if (plan.mode === "local" && input.kit === undefined && info.version === undefined)
    throw new HostError(`could not read which sproutd version ${input.host} runs; pass --kit <dir | version>`);
  // A local build for an arm64 box needs a release that has an arm64 kit: say so now, not after the lock and the bundle.
  const localKit = plan.mode === "local" ? (input.kit ?? info.version) : undefined;
  if (arch === "arm64" && localKit !== undefined && KIT_VERSION.test(localKit) && !existsSync(localKit)) {
    const missing = arm64Missing(localKit);
    if (missing !== undefined) throw new HostError(`${input.host} is ${info.system}: ${missing}`);
  }
  io.head(input.name, input.host, info.version);
  io.detail(`box       ${input.host}: sproutd ${info.version ?? "(version unknown)"}, ${info.system}`);
  // Read first, so a folder that is refused gets no lock file; read again under the lock.
  const early = await box.appState(input.name);
  // A dry run takes no lock: the lock makes the folder and a file in it.
  if (input.dryRun) {
    checkFolder({ io, info, plan, input, state: early });
    io.step("ok", "dry run", "nothing built or copied", { final: true });
    return { status: "dry_run", exitCode: 0 };
  }
  checkLayout(early, input.host, `${info.apps}/${input.name}`);
  ownerCheck(early, input);
  const lock = await box.lock(input.name);
  // Set while the app has nothing deployed and this run has put nothing live: what to take away again.
  let made: Made | undefined;
  try {
    const state = await box.appState(input.name);
    if (isNew(state)) made = { ...lock.made };
    const owner = checkFolder({ io, info, plan, input, state });
    const release = releaseId(clock.now(), state.releases);
    if (made !== undefined) made.release = release;
    const stamp = makeStamp(input.git, clock.now());
    if (stamp.sha !== undefined) io.detail(`commit    ${stamp.sha}${stamp.dirty ? " (with uncommitted changes)" : ""}`);
    await buildRelease(deps, {
      input,
      info,
      plan,
      release,
      stamp,
      kit: input.kit ?? info.version!,
      arch,
    });
    made = undefined;
    if (owner === "write") await box.setOwner(input.name, OWNER);
    const previous = (await box.switchTo(input.name, release)) ?? state.current;
    let row: ReloadRow;
    let verdict: Verdict;
    try {
      row = await box.reload(input.name);
      verdict = await judge(box, clock, row, {
        name: input.name,
        probePath: input.probePath,
        wait: input.wait,
        windowMs: input.windowMs ?? WATCH_MS,
      });
    } catch (error) {
      await relink(box, input.name, previous, io).catch(() => undefined);
      await box.removeReleases(input.name, [release]).catch(() => undefined);
      throw error;
    }
    const first = previous === undefined && state.releases.length === 0;
    return await finish({
      box,
      io,
      clock,
      name: input.name,
      release,
      stamp,
      previous,
      row,
      verdict,
      first,
      state,
      made: { ...lock.made, release, owner: owner === "write" ? { previous: state.owner } : undefined },
    });
  } finally {
    if (made !== undefined) await box.abandon(input.name, made).catch(() => undefined);
    await lock.release();
  }
}

const seconds = (from: number, clock: HostClock) => `${((clock.now().getTime() - from) / 1000).toFixed(1)} s`;

type BuildContext = {
  input: HostDeployInput;
  info: BoxInfo;
  plan: BuildPlan;
  release: string;
  stamp: DeployStamp;
  kit: string;
  arch: SproutdArch;
};

/**
 * The build, timed, on the box or here, then the copy of a local build. A failed build prints its `✗ built` line and the lines
 * that explain it, and ends the run with its exit code. The staged project lives until the copy, which takes the bundle from it.
 */
async function buildRelease(deps: HostDeployDeps, context: BuildContext): Promise<void> {
  const { box, io, clock } = deps;
  const { input, plan, release, stamp } = context;
  const started = clock.now().getTime();
  // One stage for both sides: a build that falls back from the box compiles the same bundle here.
  const staged = deps.stage === undefined ? undefined : await deps.stage();
  try {
    if (plan.mode === "box" && (await buildOnBox(deps, context, staged, started))) {
      io.step("ok", "release", withCommit(release, stamp));
      return;
    }
    if (plan.why !== undefined) io.step("warn", "build on box", `not possible: ${plan.why}`);
    const local = clock.now().getTime();
    let source: UploadSource;
    try {
      source = await deps.build(context.kit, stamp, context.arch, staged);
      io.step("ok", "built", `locally · ${seconds(local, clock)}`);
    } catch (error) {
      if (!(error instanceof BuildFailed)) throw error;
      io.step("fail", "built", `locally: ${error.head}`);
      for (const line of error.details) io.why(line);
      throw new Reported(error.exitCode);
    }
    const more = [...(source.project?.paths ?? []), ...(source.bundle?.paths ?? [])];
    io.detail(`copy      releases/${release} (${[...source.files, ...more].join(", ")})`);
    await box.upload(input.name, release, source);
    io.step("ok", "copied", withCommit(release, stamp));
  } finally {
    await staged?.dispose().catch(() => undefined);
  }
}

/** A compile the box killed (out of memory, or stopped from outside) ends in a signal: the exit code is 128 plus its number. */
const killed = (code: number): boolean => code >= 128;

/** Whether the box built the release; false after a `!` line that says why the build goes on locally. */
async function buildOnBox(
  deps: HostDeployDeps,
  context: BuildContext,
  staged: StagedProject | undefined,
  started: number,
): Promise<boolean> {
  const { box, io, clock } = deps;
  const { input, info, plan, release } = context;
  if (staged === undefined) throw new HostError("this build cannot be staged for the box");
  const forced = input.build === "box";
  let result: CompileResult;
  try {
    const dir = await box.stage(input.name, release, staged.source);
    io.detail(`stage     ${dir} (${staged.source.files.join(", ")})`);
    if (!info.kitCached) io.step("wait", "first build", "downloading the toolchain");
    result = await box.compile({
      name: input.name,
      release,
      dir,
      capMiB: plan.capMiB!,
      assets: staged.source.project?.paths ?? [],
      stamp: releaseRecord(context.stamp, { cli: CLI_VERSION, bundle: staged.bundle }),
      bundleSha: staged.bundle.sha256,
    });
  } finally {
    await box.cleanBuild(input.name).catch(() => undefined);
  }
  for (const line of "log" in result ? result.log : []) io.detail(`sproutd   ${line}`);
  if (result.status === "built") {
    io.detail(`module    sha256 ${result.sha}`);
    io.detail(`bundle    sha256 ${staged.bundle.sha256}`);
    io.step("ok", "built", `on box · ${seconds(started, clock)}`);
    if (result.record === "failed") io.step("warn", "build.json", "the box could not write the deploy record into it");
    if (result.record === "partial")
      io.step("warn", "build.json", "no sproutd version or ABI: the box's kit manifest was not read");
    return true;
  }
  const lines = "log" in result ? result.log.slice(-6) : [];
  const stop = (head: string, code = 1): never => {
    io.step("fail", "built", `on box: ${head}`);
    for (const line of lines) io.why(line);
    throw new Reported(code);
  };
  switch (result.status) {
    case "busy":
      return stop("another build has held the box's build lock for 15 minutes");
    case "no_module":
      return stop("the compile wrote no module");
    case "changed":
      return stop("module.so changed while the release was assembled");
    case "bundle_changed":
      return stop("the bundle the release keeps is not the one that was sent");
    case "no_scope":
      if (forced) return stop("the box cannot start a memory-capped scope (systemd-run --user --scope)");
      io.step("warn", "build on box", "not possible: no systemd user scope");
      return false;
    case "failed":
      if (!killed(result.code)) return stop(`compile failed (exit ${result.code})`, result.code === 2 ? 2 : 1);
      if (forced) return stop(`the compile was killed (exit ${result.code}), probably out of memory`);
      io.step("warn", "build on box", `killed (exit ${result.code}), probably out of memory`);
      return false;
    default:
      return result satisfies never;
  }
}

/** What a verdict that kept the version says after the health check: the live release, or that nothing changed. */
function liveLine(
  io: HostIo,
  verdict: Verdict & { kind: "ok" },
  serving: { release: string; stamp: DeployStamp | undefined; now: Date },
): void {
  if (verdict.unchanged) io.step("ok", "unchanged", "same module", { final: true });
  else io.step("ok", "live", servingText(serving.release, serving.stamp, serving.now), { final: true });
}

/** The stamp of a release on the box; a release that has none, or that cannot be read, has none. */
async function stampOf(box: Box, name: string, release: string): Promise<DeployStamp | undefined> {
  try {
    return await box.releaseStamp(name, release);
  } catch {
    return undefined;
  }
}

/** A verdict with no daemon rollback behind it: the version stays linked, and the line says why that is not a rollback. */
function failingLines(io: HostIo, verdict: Verdict & { kind: "failing" }): void {
  if (verdict.target !== undefined) io.detail(`probe     ${verdict.sent} requests to ${verdict.target}`);
  io.step("fail", "health check", `${verdict.failures}/${verdict.sent} requests failed`);
  io.step("warn", "no rollback", "no earlier release to go back to", {
    final: true,
  });
}

async function finish(input: {
  box: Box;
  io: HostIo;
  clock: HostClock;
  name: string;
  release: string;
  stamp: DeployStamp;
  previous: string | undefined;
  row: ReloadRow;
  verdict: Verdict;
  first: boolean;
  state: AppState;
  made: Made;
}): Promise<HostOutcome> {
  const { box, io, clock, name, release, previous, row, verdict } = input;
  if (verdict.kind === "bad") {
    failedCheck(io, row, verdict.reason);
    const was = previous === undefined ? undefined : await stampOf(box, name, previous);
    let gone = false;
    if (previous !== undefined) {
      await relink(box, name, previous, io);
      await box.removeReleases(name, [release]);
    } else if (input.first) gone = await box.abandon(name, input.made);
    const served =
      previous !== undefined
        ? `serving ${servingText(previous, was, clock.now())}`
        : input.first
          ? gone
            ? "app folder removed"
            : "release removed"
          : "nothing was serving before";
    io.step("undo", "rolled back", served, { final: true });
    return {
      status: "rolled_back",
      release,
      reason: verdict.reason,
      exitCode: 1,
    };
  }
  warningLines(io, row);
  if (verdict.kind === "failing") {
    failingLines(io, verdict);
    return {
      status: "failing",
      release,
      version: row.version,
      reason: verdict.reason,
      exitCode: 1,
    };
  }
  healthCheck(io, verdict);
  const gone = releasesToRemove([...input.state.releases, release], [release, previous]);
  await box.removeReleases(name, gone);
  // The release this run made is deployed now, whatever the build took: its age is counted from its own stamp.
  liveLine(io, verdict, { release, stamp: input.stamp, now: new Date(input.stamp.at) });
  return {
    status: verdict.unchanged ? "unchanged" : "deployed",
    release,
    version: row.version,
    exitCode: 0,
  };
}

export type HostRollbackInput = {
  host: string;
  name: string;
  force: boolean;
  to?: string;
  wait: boolean;
  probePath: string;
  windowMs?: number;
};

/** Points `current` at an earlier release (the one before the live one, or `to`) and reloads, with the deploy's verdict. */
export async function rollbackOnHost(
  input: HostRollbackInput,
  deps: Omit<HostDeployDeps, "build">,
): Promise<HostOutcome> {
  const { box, io, clock } = deps;
  checkAppName(input.name);
  const info = await box.probe();
  refuseBox(info, input.host, false);
  const early = await box.appState(input.name);
  if (!early.exists) throw new HostError(`${input.name} is not on ${input.host}`);
  checkLayout(early, input.host, `${info.apps}/${input.name}`);
  ownerCheck(early, input);
  const lock = await box.lock(input.name);
  try {
    const state = await box.appState(input.name);
    checkLayout(state, input.host, `${info.apps}/${input.name}`);
    ownerCheck(state, input);
    const target = chooseRollbackTarget(state.releases, state.current, input.to);
    const from = state.current;
    io.head(input.name, input.host, info.version);
    io.detail(`box       ${input.host}: sproutd ${info.version ?? "(version unknown)"}, ${info.system}`);
    io.detail(`from      ${from ?? "none"}`);
    await box.switchTo(input.name, target);
    io.step("ok", "relinked", target);
    let row: ReloadRow;
    let verdict: Verdict;
    try {
      row = await box.reload(input.name);
      verdict = await judge(box, clock, row, {
        name: input.name,
        probePath: input.probePath,
        wait: input.wait,
        windowMs: input.windowMs ?? WATCH_MS,
      });
    } catch (error) {
      await relink(box, input.name, from, io).catch(() => undefined);
      throw error;
    }
    if (verdict.kind === "bad") {
      if (from !== undefined) {
        await box.switchTo(input.name, from);
        await box.reload(input.name);
      }
      failedCheck(io, row, verdict.reason);
      const was = from === undefined ? undefined : await stampOf(box, input.name, from);
      io.step(
        "undo",
        "restored",
        from === undefined ? "nothing was serving before" : `serving ${servingText(from, was, clock.now())}`,
        { final: true },
      );
      return {
        status: "rolled_back",
        release: target,
        reason: verdict.reason,
        exitCode: 1,
      };
    }
    warningLines(io, row);
    if (verdict.kind === "failing") {
      failingLines(io, verdict);
      return {
        status: "failing",
        release: target,
        reason: verdict.reason,
        exitCode: 1,
      };
    }
    healthCheck(io, verdict);
    if (verdict.unchanged) io.step("ok", "unchanged", "already live", { final: true });
    else
      io.step("ok", "live", servingText(target, await stampOf(box, input.name, target), clock.now()), {
        final: true,
      });
    return {
      status: verdict.unchanged ? "unchanged" : "deployed",
      release: target,
      version: row.version,
      exitCode: 0,
    };
  } finally {
    await lock.release();
  }
}

/** The releases of an app on the box, oldest first, with the live one marked. */
export async function listOnHost(
  input: { host: string; name: string },
  deps: Pick<HostDeployDeps, "box" | "io">,
): Promise<string[]> {
  const info = await deps.box.probe();
  refuseBox(info, input.host, false);
  const state = await deps.box.appState(checkAppName(input.name));
  if (!state.exists) throw new HostError(`${input.name} is not on ${input.host}`);
  const sorted = [...state.releases].sort(compareReleases);
  for (const id of sorted) deps.io.list(`${id === state.current ? "*" : " "} ${id}`);
  return sorted;
}
