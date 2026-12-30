#!/usr/bin/env bun
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { basename, dirname, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { isString } from "./json";
import { ignoredSettings, projectEnv, type ProjectEnv } from "./project-env";
import { MODULE_FILE, moduleInputDigest, recordBuiltModule, reusableModule } from "./module-cache";
import { isBindingName, type SproutboatConfig } from "./config";
import {
  checkWranglerFile,
  sproutdBuildInfo,
  sproutdModuleConfig,
  writeSproutdLayout,
  type SproutdBuildInfo,
} from "./sproutd-layout";
import { KIT_BUN_ENV, kitBunVersion, resolveKitBun, type KitBun } from "./kit-bun";
import {
  archLabel,
  kitCacheRoot,
  kitCompatNotes,
  kitCompileCache,
  kitZigHint,
  moduleArchRefusal,
  needsZigDownload,
  parseKitRefusals,
  parseSproutdArch,
  readKitBuild,
  resolveSproutdKit,
  runKitCompile,
  type SproutdKit,
} from "./sproutd-kit";
import { ALLOW_LEGACY_ENV_FLAG, legacyHandlerRefusal, legacyHandlerWarning, scanForGlobalEnv } from "./legacy-handler";
import { validateHttpSyncSource } from "./source";
import { buildArtifact, emitGenerated } from "./build";
import { LEGACY_TYPES_FILE, TYPES_FILE } from "./types-gen";
import { checkTypes, parseTypesArgs, planTypes, refreshTypes, removeLegacyTypes, TYPES_USAGE } from "./types-cmd";
import { bundleHandler, BundleError, type BundleResult } from "./bundle";
import { devFailure, runDev } from "./dev";
import {
  assetBakeWarning,
  buildStandalone,
  describeAssetBake,
  emitStandalone,
  isReleaseBuild,
  type AssetBakePlan,
} from "./standalone-build";
import { hostTarget } from "./manifest";
import { CLI_VERSION } from "./report";
import {
  activeProfileName,
  DEFAULT_PROFILE,
  forgetToken,
  listProfiles,
  LoginStoreError,
  PROFILE_NAME,
  loginStoreFilePath,
  markChecked,
  savedProfile,
  savedProfileName,
  selectProfile,
  setDefaultTeam,
  storedProfileToken,
  storedTeamToken,
  useProfile,
} from "./credentials";
import { exitIfKeychainWaits, KeyStoreError, secretItemName } from "./keychain";
import { displayKeyName } from "./key-names";
import { formatPlaintextWarning, removedFromValue, savedStoreValue, storeLines } from "./store-output";
import { extractGlobalFlags, globalFlags, locateProject, setGlobalFlags } from "./global-flags";
import { checkOptions, ENDPOINT_COMMANDS } from "./options";
import { chooseTarget, TargetError, type Target, type TargetInput } from "./target";
import { BuildFailed, HostError, Reported, sshBox } from "./host-box";
import { assetsPathForHost, hasHostFlag, hostOnlyFlag, parseHostArgs, type HostArgs } from "./host-cli";
import { deployToHost, listOnHost, rollbackOnHost, type StagedProject } from "./host-deploy";
import {
  buildWaitLine,
  createHostIo,
  formatStep,
  toolchainDownloadLine,
  type HostIo,
  type Verbosity,
} from "./host-output";
import { consoleLog, setDefaultLog } from "@sproutboat/dev/log";
import { bundleRecord, gitInfo, KEPT_DIR } from "./host-stamp";
import {
  BUNDLE_PATH,
  hostAssetsRefusal,
  projectBlocksBoxBuild,
  stagedNameClash,
  stagedWrangler,
  type StagedWrangler,
} from "./host-stage";
import { servedWith } from "./assets-guard";
import { localHostBuild } from "./host-local-build";
import { openSsh, SshError } from "./host-ssh";
import {
  ASSETS_ONLY_MAIN,
  assetsOnlySource,
  configAccount,
  configMigrationsDir,
  describePlatformName,
  resolveWorkersDev,
} from "./account-field";
import {
  dialectOf,
  findRedirect,
  LEGACY_FILE,
  loadProjectText,
  SETTINGS_FILE,
  type LoadedProject,
  type Redirect,
} from "./project-config";
import { APP_NAME_MAX, WORKERS_COMPAT_FLOOR } from "./wrangler-config";
import { DATA_ERROR_STATUSES } from "./data-errors";
import {
  cloudLogout,
  CloudError,
  DEFAULT_API_URL,
  detectKind,
  EndpointRedirectError,
  NotCloudError,
  notCloudMessage,
  ensureLoginStore,
  envToken,
  fetchWhoami,
  KeyRefusedError,
  loginAndStore,
  resolveSession,
  storeGivenKey,
  type CloudIo,
} from "./cloud";
import { chooseUpload, hiddenObjectsWarning, type BundleUpload } from "./bundle-deploy";
import { fetchMulti, RedirectRefusedError } from "./multi-fetch";
import { openInBrowser } from "./open-url";
import {
  BundleKindUnavailable,
  buildAndDeploy,
  buildAssetBundle,
  type CertOutcome,
  checkServiceBindings,
  CLOUD_PROJECT_RE,
  compileModule,
  deleteCloudApp,
  deployToCloud,
  formatKiB,
  formatSeconds,
  hostFor,
  Interrupted,
  linkSplitKb,
  makeCall,
  tailBuild,
  waitForApply,
} from "./cloud-deploy";
import { writePrepareOut } from "./prepare-out";
import {
  checkDurableObjectExports,
  describeCloudBindings,
  mapCloudBindings,
  type CloudBindings,
} from "./cloud-bindings";
import {
  APPLY_USAGE,
  applyMigrations,
  CREATE_USAGE,
  createMigration,
  D1UsageError,
  DEFAULT_MIGRATIONS_DIR,
  EXECUTE_USAGE,
  executeSql,
  LIST_USAGE,
  listMigrations,
  localDatabasePath,
  migrationsGlob,
  requireMigrationsFolder,
  localRunner,
  parseD1Flags,
  pickBinding,
  remoteRunner,
  type D1Io,
  type MigrationsOptions,
  type Runner,
} from "./d1-cli";
import { EXPORT_USAGE, exportD1 } from "./d1-export";
import { migrateOverSsh, sproutdStateRunner } from "./host-d1";
import {
  deleteCloudSecret,
  listCloudSecrets,
  storedSecretNames,
  unsetSecretWarnings,
  patchCloudSecrets,
  putCloudSecret,
  secretWarningLines,
  readSecretsFile,
} from "./cloud-secrets";
import {
  addCloudDomain,
  deleteCloudDomain,
  describeClaims,
  describeCloudRoutes,
  listCloudClaims,
  listCloudRoutes,
  verifyCloudDomain,
} from "./cloud-domains";
import { parseBulkSecrets, type BulkPlan } from "./secrets-bulk";
import { missingRequiredSecrets, requiredSecretsMessage } from "./required-secrets";
import {
  cloudTarget,
  DELETE_USAGE as R2_DELETE_USAGE,
  deleteObject,
  GET_USAGE as R2_GET_USAGE,
  getObject,
  OBJECT_MAX_BYTES,
  readCapped,
  parseObjectArgs,
  parseObjectPath,
  PUT_USAGE as R2_PUT_USAGE,
  putObject,
  R2UsageError,
  type ObjectTarget,
} from "./r2-objects";
import { localKvBinding, localKvBulk, localKvKey, localObjectTarget, openLocalStore, type KvIo } from "./local-storage";
import { resourceLocation, unknownArguments } from "./wrangler-output";
import {
  cloudNoVersions,
  DeploymentsUsageError,
  fetchDeployments,
  fetchLive,
  formatDeployment,
  formatStatus,
  LIST_USAGE as DEPLOYMENTS_LIST_USAGE,
  parseDeploymentsArgs,
  STATUS_USAGE as DEPLOYMENTS_STATUS_USAGE,
  TAIL_USAGE as DEPLOYMENTS_TAIL_USAGE,
  tailSummary,
} from "./deployments-cli";
import { hostname as osHostname, platform as osPlatform, arch as osArch } from "node:os";
import { CLI_NAME, COMMANDS, ENV_VARS, helpText, resolveCommand } from "./surface";
import {
  cloudUnavailable,
  positionalIndexes,
  routeStorage,
  StorageUsageError,
  type KvContents,
  type StorageName,
} from "./storage-cli";
import { bannerLines, bannerPlan, createBanner, type Banner, type BannerPlan } from "./banner";
import { markNoticeShown, noticeShownAt, outdatedVersion, updateHint } from "./update-check";
import { amber, bold, colorEnabled, colorWanted, dim, ok, rose } from "./style";
import { writeErr } from "./output";
import { cleanLocksOnSignal, WAITING_FOR_BUILD } from "./held-locks";
import {
  deleteNeedsConfirmation,
  formatFailure,
  formatUsageError,
  messageFailure,
  missingConfig,
  missingConfigFile,
  refusedEnvKey,
  refusedGivenKey,
  refusedKey,
  teamChoiceFailure,
  TEAM_CANCEL_WAYS,
  type Failure,
} from "./failure";
import { promptConfirm, promptList } from "./prompt";
import { formatWhoami, type WhoamiTeam } from "./whoami-output";
import { formatLoginComplete, formatLogout, type LoginLine } from "./login-output";
import { createCloudOutput } from "./cloud-output";
import {
  createCommandOutput,
  formatCompiledValue,
  parseOutputFlags,
  startLongStep,
  type CommandOutput,
  type LongStep,
} from "./command-output";
import { launchFailure } from "./run";
import { InitError, parseInitArgs, runInit, terminalInitIo } from "./init";
import { pathToFileURL } from "node:url";
import { constants as osConstants } from "node:os";
import { inspectToolchain } from "./toolchain";
import { isLinuxTarget, parseTarget, TARGET_NAMES, type BuildTarget } from "./targets";
import { writeDeployFiles } from "./standalone-deploy";
import {
  cloudTailRequest,
  DEFAULT_RECENT_LINES,
  explainTailRefusal,
  recentCloudLogs,
  shortSecretWarnings,
  withTimes,
} from "./cloud-logs";
import { parseTailArgs, runTail, TAIL_USAGE, TailError, tailQuery, type TailArgs } from "./tail";
import { followLog, LogFilter, readLogStream } from "./tail-log";
import { EnvFileError, MissingSecretsError } from "./env-file";
import { parseRunArgs, planRun, RUN_USAGE, RunError } from "./run";

// A compiled Bun executable is not a general-purpose `bun` command. Porffor
// is acquired after installation, so run its external ESM launcher through an
// explicit private mode inside the packaged runtime.
const internalModeAt = process.argv.slice(1, 3).indexOf("__porffor") + 1;
if (internalModeAt > 0) {
  const launcher = process.argv[internalModeAt + 1];
  if (!launcher) throw new Error("internal Porffor mode requires a launcher path");
  process.argv.splice(1, internalModeAt + 1, launcher);
  await import(pathToFileURL(launcher).href);
  process.exit(0);
}

const defaultApiUrl = DEFAULT_API_URL;

let projectEnvironment: ProjectEnv | undefined;

/** The shell's environment with the .env files of the start folder, read once. */
function environment(): ProjectEnv {
  projectEnvironment ??= projectEnv();
  return projectEnvironment;
}

/** A command that would ask a Cloud stops here when a .env file names the address: its token and login may be meant for that one. */
function refuseFileAddress(options: { usesUrl: boolean }): void {
  const found = environment().addressInFile.find(({ name }) => name !== "SPROUTBOAT_API_URL" || options.usesUrl);
  if (found === undefined) return;
  const flag = found.name === "SPROUTBOAT_API_URL" ? " or pass --api-url" : "";
  fail(
    `${found.name} is set in ${found.file}, and the CLI does not take it from a file; if you want it, set it in your shell or CI${flag}, else remove it from ${found.file}`,
  );
}

/**
 * The one place the endpoint and the stored profile are chosen (baronunread/sproutboat#204); `chooseTarget` (target.ts)
 * holds the precedence. The choice is also what the credential lookups use for the rest of the run.
 */
async function resolveApiUrl(
  explicitApiUrl?: string,
  options: { allowNewProfile?: boolean; tokenFlag?: boolean } = {},
): Promise<{ apiUrl: string; source: string; target: Target }> {
  const flagUrl = explicitApiUrl ?? globalFlags().apiUrl;
  refuseFileAddress({ usesUrl: !flagUrl });
  warnIgnoredSettings();
  const env = environment().cli;
  const profiles: Record<string, { apiUrl: string }> = {};
  for (const { name, profile } of await listProfiles()) profiles[name] = { apiUrl: profile.apiUrl };
  const input: TargetInput = {
    flagUrl,
    flagProfile: globalFlags().profile,
    envUrl: env.SPROUTBOAT_API_URL || undefined,
    envProfile: env.SPROUTBOAT_PROFILE || undefined,
    profiles,
    activeProfile: await activeProfileName(),
    defaultUrl: defaultApiUrl,
    allowNew: options.allowNewProfile,
  };
  let target: Target;
  try {
    target = chooseTarget(input);
    const profileFile = environment().fileOf("SPROUTBOAT_PROFILE");
    const token = envToken(env);
    const shellToken = options.tokenFlag === true || (token !== undefined && environment().fromShell(token.source));
    // A token of the shell goes only where the shell alone would have sent it.
    if (
      profileFile !== undefined &&
      shellToken &&
      chooseTarget({ ...input, envProfile: undefined }).apiUrl !== target.apiUrl
    )
      fail(
        `SPROUTBOAT_PROFILE in ${profileFile} points to ${target.apiUrl}, and a token you give yourself is not sent to an address a file chose; pass --profile ${env.SPROUTBOAT_PROFILE}, or set SPROUTBOAT_PROFILE in your shell or CI`,
      );
  } catch (error) {
    if (error instanceof TargetError) fail(error.message);
    throw error;
  }
  selectProfile(target.profile?.name);
  return { apiUrl: target.apiUrl, source: target.source, target };
}

let saidIgnored = false;

/** Up to 0.81.0 a .env file could set these too. Losing that must not go unnoticed. */
function warnIgnoredSettings(): void {
  if (saidIgnored) return;
  saidIgnored = true;
  const own = ENV_VARS.map((e) => e.name).filter((name) => name.startsWith("SPROUTBOAT_"));
  const other = ["SPROUTBOAT_UPLOAD", "SPROUTBOAT_CERT_WAIT_MS", "SPROUTBOAT_CERT_POLL_MS", "XDG_CONFIG_HOME"];
  const names = ignoredSettings([...new Set([...own, ...other])], environment());
  if (names.length > 0)
    writeErr(amber(`! ignored in .env: ${names.join(", ")}; if you want them, set them in your shell or CI`));
}

/** The profile and endpoint lines: omitted for the default profile and endpoint, and under `-q`; true when printed. */
async function printTarget(target: Target, options: { verbosity?: Verbosity } = {}): Promise<boolean> {
  if (options.verbosity === "quiet") return false;
  if (target.apiUrl === DEFAULT_API_URL && (target.profile === undefined || target.profile.name === DEFAULT_PROFILE))
    return false;
  const profile = target.profile;
  const name = profile?.name ?? (await savedProfileName(target.apiUrl));
  const why = profile
    ? `${profile.source}${profile.exists ? "" : ", new"}`
    : name
      ? "the stored login for this endpoint"
      : "nothing stored for this endpoint";
  const credential = envToken(environment().cli);
  const profileValue = `${name ?? "-"}  (${why}${credential ? `; the credential comes from ${credential.source}` : ""})`;
  process.stdout.write(`${"profile".padEnd(10)}${dim(profileValue)}\n`);
  const sourceLabel =
    target.source === "profile" ? `profile ${profile?.name}` : target.source === "default" ? "default" : target.source;
  process.stdout.write(`${"endpoint".padEnd(10)}${dim(`${target.apiUrl}  (${sourceLabel})`)}\n`);
  return true;
}

function commandOutput(verbosity: Verbosity = "normal") {
  return createCommandOutput(
    { verbosity, color: colorEnabled },
    { out: (line) => void process.stdout.write(`${line}\n`), err: writeErr },
  );
}

function failWith(failure: Failure): never {
  for (const line of formatFailure(failure, { color: colorWanted(Boolean(process.stderr.isTTY), process.env) }))
    process.stderr.write(`${line}\n`);
  process.exit(1);
}

function fail(message: string): never {
  writeErr(`${rose("✗")} ${message}`);
  process.exit(1);
}

/** The command was invoked wrong (missing or unknown arg). Exit 2, the getopt convention, so scripts can tell it from a
 * failure. `usage` is the grammar without the `usage: sproutboat ` prefix, one line per segment. */
function usageError(what: string, usage: string | readonly string[], exitCode = 2): never {
  const style = { color: colorWanted(Boolean(process.stderr.isTTY), process.env) };
  for (const line of formatUsageError(what, usage, style)) writeErr(line);
  process.exit(exitCode);
}

function locate(directory?: string) {
  try {
    return locateProject(directory);
  } catch (error) {
    if (error instanceof Error) return fail(error.message);
    throw error;
  }
}

const noticed = new Set<string>();

/** What a handler that reads a global `env` under a wrangler config meets: `check` and `deploy` refuse it (unless
 * --allow-legacy-env), the other commands warn. */
let legacyEnvPolicy: "warn" | "refuse" = "warn";
function refuseLegacyEnv(args: string[]): void {
  if (!args.includes(ALLOW_LEGACY_ENV_FLAG)) legacyEnvPolicy = "refuse";
}

/** A Wrangler file's older date is Cloudflare's, not Sproutboat's: the build runs it as the floor, and the report says so. */
function describeDate(declared: string | undefined): string[] {
  return declared === undefined
    ? []
    : [
        `compat    ${declared} is Cloudflare's date: the build uses ${WORKERS_COMPAT_FLOOR}, so handlers get (request, env, ctx) as on Workers`,
      ];
}

/** The limits a deploy sends and where each came from: the file is committed and the overrides are not, so say which won. */
function describeLimits(limits: Record<string, number | undefined>, sources: Record<string, string>): string[] {
  const entries = Object.entries(limits).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return [];
  return [`limits    ${entries.map(([key, value]) => `${key} ${value} (${sources[key] ?? "config"})`).join(", ")}`];
}

/** The environment a Wrangler-dialect config resolves: `--env`, else `CLOUDFLARE_ENV` from the shell or `.env` (the flag wins, as in Wrangler). */
function selectedEnv(): string | undefined {
  return globalFlags().env ?? (environment().cli.CLOUDFLARE_ENV || undefined);
}

/** Management commands must remain usable when a local checkout is incomplete. */
async function readProjectConfig(directory?: string) {
  const { directory: projectDirectory, configPath, shadowed } = locate(directory);
  let configSource: string;
  try {
    configSource = await readFile(configPath, "utf8");
  } catch {
    if (globalFlags().config === undefined) failWith(missingConfig(projectDirectory));
    failWith(missingConfigFile(configPath));
  }
  const configFile = basename(configPath);
  const env = selectedEnv();
  let redirect: Redirect | undefined;
  if (dialectOf(configPath) === "wrangler") {
    const found = findRedirect(projectDirectory);
    if (!found.ok) failWith(messageFailure(found.error));
    redirect = found.redirect;
  }
  let loaded: LoadedProject;
  if (redirect === undefined)
    loaded = loadProjectText(configFile, configSource, {
      directory: projectDirectory,
      env,
      inherited: environment().cli,
    });
  else {
    const generated = await readFile(redirect.path, "utf8");
    loaded = loadProjectText(basename(redirect.path), generated, {
      directory: projectDirectory,
      env,
      inherited: environment().cli,
      redirected: { prefix: redirect.prefix },
    });
    if (!noticed.has("redirect")) {
      noticed.add("redirect");
      writeErr(dim(`using ${redirect.display}, the config your build generated (.wrangler/deploy/config.json)`));
    }
  }
  if (!loaded.ok) failWith(messageFailure(loaded.errors.join("\n")));
  if (loaded.dialect === "legacy" && globalFlags().env !== undefined && command !== "dev")
    fail(
      `${command} does not use --env with sproutboat.jsonc: it only selects .dev.vars.<name> and the .env.<name> files for \`dev\`, and this file has no environments. Rename it to wrangler.jsonc to use env.<name>.`,
    );
  // A command reads the config more than once; each notice is printed once per process.
  const say = (key: string, line: string) => {
    if (noticed.has(key)) return;
    noticed.add(key);
    writeErr(amber(line));
  };
  for (const warning of loaded.warnings) say(warning, `! ${warning}`);
  if (loaded.dialect === "legacy")
    say(
      "legacy",
      "! sproutboat.jsonc is deprecated: Sproutboat now reads wrangler.jsonc (the file Cloudflare's tools use). Rename it and rewrite the bindings as Wrangler's; this file keeps working for now.",
    );
  else if (shadowed.includes(LEGACY_FILE))
    say("shadowed", `! using ${configFile}; sproutboat.jsonc is legacy and ignored`);
  const settings =
    loaded.dialect === "wrangler" ? await legacyOnly(projectDirectory, loaded.dialect, shadowed) : undefined;
  return {
    directory: projectDirectory,
    config: loaded.value,
    account: loaded.account,
    migrationsDir: loaded.migrationsDir,
    migrationsDirs: loaded.migrationsDirs,
    migrationsPatterns: loaded.migrationsPatterns,
    migrationsTables: loaded.migrationsTables,
    d1Names: loaded.d1Names,
    workersDev: resolveWorkersDev(loaded.workersDev),
    configFile,
    dialect: loaded.dialect,
    limits: loaded.limits,
    limitSources: loaded.limitSources,
    dev: loaded.dev,
    env,
    declaredDate: loaded.declaredDate,
    ignoredLegacy: settings,
  };
}

/** `deploy` refuses while an ignored `sproutboat.jsonc` beside the Wrangler file still carries the team, a database folder or
 * pinned ids: switching files silently could deploy to another team or bind other stores. */
async function refuseWhileLegacyDiffers(directory?: string): Promise<void> {
  let location: ReturnType<typeof locate>;
  try {
    location = locateProject(directory);
  } catch {
    return;
  }
  const carried = await legacyOnly(
    location.directory,
    basename(location.configPath) === LEGACY_FILE ? "legacy" : "wrangler",
    location.shadowed,
  );
  if (carried === undefined || carried.length === 0) return;
  fail(
    `${basename(location.configPath)} wins over sproutboat.jsonc, which still carries ${carried.join(", ")}. Moving to ${basename(location.configPath)} silently could deploy to another team or bind other stores. Put the team in ${SETTINGS_FILE}, drop the pinned ids, then delete sproutboat.jsonc (or deploy with --config sproutboat.jsonc to keep using it).`,
  );
}

/** What an ignored legacy `sproutboat.jsonc` beside the winning Wrangler file still carries that the winner does not: the
 * team, a database folder or a pinned id. A deploy refuses until the user says which file is right. */
async function legacyOnly(directory: string, dialect: string, shadowed: string[]): Promise<string[] | undefined> {
  if (dialect !== "wrangler" || !shadowed.includes(LEGACY_FILE)) return undefined;
  let text: string;
  try {
    text = await readFile(resolve(directory, LEGACY_FILE), "utf8");
  } catch {
    return undefined;
  }
  const carried: string[] = [];
  if (configAccount(text) !== undefined) carried.push("account");
  if (configMigrationsDir(text) !== undefined) carried.push("migrations_dir");
  if (/"(?:kv|d1|r2|queue)_[0-9a-f]{24}"/.test(text)) carried.push("pinned resource ids");
  return carried;
}

const entryLabel = (config: { main: string }) => (config.main === ASSETS_ONLY_MAIN ? "assets only" : config.main);

async function readProject(directory?: string) {
  const project = await readProjectConfig(directory);
  let sourcePath = resolve(project.directory, project.config.main);
  if (project.config.main === ASSETS_ONLY_MAIN) {
    // A Worker with only static assets: there is no entry file, so the small one that hands every miss to the assets is written
    // into .sproutboat/ (the local state folder) and bundled like any other.
    sourcePath = resolve(project.directory, ".sproutboat", "assets-only.js");
    await mkdir(dirname(sourcePath), { recursive: true });
    await writeFile(sourcePath, assetsOnlySource(project.config.assets?.binding ?? "ASSETS"));
  }
  let source: string;
  try {
    source = await readFile(sourcePath, "utf8");
  } catch {
    fail(`entry point not found: ${project.config.main}`);
  }
  // #89 — resolve imports first, then hold the *bundled* module to the
  // capability rules. Validating the entry file instead would let a dependency
  // smuggle in a Node API the handler is not allowed to touch.
  let bundle: BundleResult;
  try {
    bundle = await bundleHandler(sourcePath, project.directory, {
      compatibilityDate: project.config.compatibility_date,
    });
  } catch (cause) {
    if (cause instanceof BundleError) failWith(messageFailure(cause.message));
    failWith(messageFailure(cause instanceof Error ? cause.message : String(cause)));
  }
  const supported = validateHttpSyncSource(bundle.code, project.config.compatibility_date);
  if (!supported.ok) failWith(messageFailure(supported.errors.join("\n")));
  if (project.dialect === "wrangler" && project.config.main !== ASSETS_ONLY_MAIN && !noticed.has("legacy-handler")) {
    const legacy = scanForGlobalEnv(sourcePath, project.directory);
    if (legacy !== undefined) {
      if (legacyEnvPolicy === "refuse") fail(legacyHandlerRefusal(legacy, project.configFile).join("\n"));
      noticed.add("legacy-handler");
      for (const line of legacyHandlerWarning(legacy, project.configFile)) writeErr(amber(line));
    }
  }
  return { ...project, sourcePath, source, bundle };
}

/** `deploy` refuses a legacy-style handler before it logs in, provisions or builds anything: the scan reads source only. */
async function refuseLegacyHandlerEarly(directory?: string): Promise<void> {
  if (legacyEnvPolicy !== "refuse") return;
  const project = await readProjectConfig(directory);
  if (project.dialect !== "wrangler" || project.config.main === ASSETS_ONLY_MAIN) return;
  const legacy = scanForGlobalEnv(resolve(project.directory, project.config.main), project.directory);
  if (legacy !== undefined) fail(legacyHandlerRefusal(legacy, project.configFile).join("\n"));
}

async function init(args: string[], verbosity: Verbosity = "normal") {
  const parsed = parseInitArgs(args);
  if ("error" in parsed) usageError(parsed.error, usageOf("init"));
  try {
    await runInit(parsed, terminalInitIo(CLI_VERSION, commandOutput(verbosity)));
  } catch (cause) {
    if (cause instanceof InitError) failWith(cause.failure ?? { what: cause.message, next: cause.next });
    throw cause;
  }
}

async function check(args: string[], verbosity: Verbosity = "normal") {
  refuseLegacyEnv(args);
  const project = await readProject(args.find((arg) => !arg.startsWith("-")));
  const io = commandOutput(verbosity);
  io.step("ok", "checked", project.config.name, { final: true });
  io.info("entry", `${entryLabel(project.config)} · native-fetch`, { always: true });
  for (const line of describeDate(project.declaredDate))
    io.info("compat", line.replace(/^compat\s+/, ""), { always: true });
  io.info("project", resolve(project.directory, project.configFile));
}

async function types(args: string[], verbosity: Verbosity = "normal") {
  const parsed = parseTypesArgs(args);
  if ("error" in parsed) usageError(parsed.error, TYPES_USAGE);
  // A positional that is a directory is the project directory, as it was before the positional became the output file.
  const project = await readProjectConfig(
    parsed.positional !== undefined && existsSync(parsed.positional) && (await stat(parsed.positional)).isDirectory()
      ? parsed.positional
      : undefined,
  );
  const plan = await planTypes(parsed, project.config, project.directory);
  const shown = relative(process.cwd(), plan.path) || TYPES_FILE;
  const io = commandOutput(verbosity);
  if (parsed.check) {
    const state = await checkTypes(plan);
    if (state === "current") {
      io.step("ok", "types", `${shown} is up to date`, { final: true });
      io.info("file", plan.path);
      return;
    }
    writeErr(
      `${rose("✗")} ${state === "missing" ? `${shown} does not exist` : `${shown} is out of date`}. Run \`sproutboat types\` to write it.`,
    );
    process.exit(1);
  }
  await mkdir(dirname(plan.path), { recursive: true });
  await writeFile(plan.path, plan.text);
  io.step("ok", "wrote", shown, { final: true });
  io.info("file", plan.path);
  if (await removeLegacyTypes(project.directory)) io.note(`  removed ${LEGACY_TYPES_FILE}, which this file replaces`);
  io.note('  Commit it, and add it to the "include" of your tsconfig. Rerun after changing the config.');
}

async function refreshProjectTypes(
  projectDir: string,
  config: SproutboatConfig,
  verbosity: Verbosity = "normal",
): Promise<void> {
  const { wrote, removedLegacy } = await refreshTypes(projectDir, config);
  const io = commandOutput(verbosity);
  if (wrote) io.step("ok", "types", `${TYPES_FILE} refreshed from the config`);
  if (removedLegacy) io.note(`  removed ${LEGACY_TYPES_FILE}, which it replaces`);
}

function startCompileProgress(verbosity: Verbosity): LongStep {
  if (verbosity === "quiet") return { stop() {} };
  return startLongStep({
    step: "compiling",
    color: colorEnabled,
    inPlace: colorEnabled,
    write: (text) => void process.stdout.write(text),
  });
}

const buildTargetInfo = (target: BuildTarget): string =>
  target === "host" ? `this machine (${hostTarget()}, local only)` : `${target} (Porffor + Zig, static)`;

async function build(directory?: string, target: BuildTarget = "linux-x86_64", verbosity: Verbosity = "normal") {
  const io = commandOutput(verbosity);
  const project = await readProject(directory);
  io.info("target", buildTargetInfo(target));
  const progress = startCompileProgress(verbosity);
  const off = cleanLocksOnSignal();
  let artifact;
  try {
    artifact = await buildArtifact({
      projectDir: project.directory,
      config: project.config,
      sourcePath: project.sourcePath,
      source: project.bundle.code,
      target,
    });
  } finally {
    off();
    progress.stop();
  }
  io.step("ok", "compiled", formatCompiledValue(artifact.compileMs, artifact.compileCache));
  io.info("output", artifact.artifactDir);
  if (target === "host")
    io.step("warn", "host build", "runs here, not deployable; drop --target host to build for a box");
  io.step("ok", "built", project.config.name, { final: true });
  return { project, artifact };
}

/**
 * #15: one executable carrying the sprout, its assets and its bindings. The Bun launcher is compiled for *this*
 * machine even with `--target linux-x86_64` in phase 0; the embedded backend removes the launcher.
 */
async function buildStandaloneBinary(
  directory: string | undefined,
  target: BuildTarget,
  deployFiles = false,
  release = false,
  verbosity: Verbosity = "normal",
) {
  const io = commandOutput(verbosity);
  const project = await readProject(directory);
  io.info("target", `standalone ${target}, ${release ? "release, LTO" : "no LTO"}`);
  const progress = startCompileProgress(verbosity);
  const off = cleanLocksOnSignal();
  let result: Awaited<ReturnType<typeof buildStandalone>> | undefined;
  let failure: unknown;
  try {
    result = await buildStandalone({
      projectDir: project.directory,
      config: project.config,
      sourcePath: project.sourcePath,
      source: project.bundle.code,
      target,
      release,
    });
  } catch (error) {
    failure = error;
  } finally {
    off();
    progress.stop();
  }
  if (result === undefined) fail(failure instanceof Error ? failure.message : String(failure));
  const mb = `${(result.bytes / 1_000_000).toFixed(1)} MB`;
  io.step("ok", "compiled", formatCompiledValue(result.compileMs, result.compileCache));
  if (result.runtimeUnits)
    io.detail(`runtime: ${result.runtimeUnits.reused} C units reused, ${result.runtimeUnits.compiled} compiled`);
  io.info("output", result.artifactDir);
  if (!release)
    io.detail("built without LTO (faster to build, slower to serve); add --release for the binary you publish");
  if (target === "linux-arm64") io.detail("linux-arm64: runs on an aarch64 Linux box, not on this machine");
  if (deployFiles && isLinuxTarget(target)) {
    io.step("ok", "built", `${result.outPath} · ${mb}`);
    const written = await writeDeployFiles({ name: project.config.name, target, binary: result.outPath });
    io.detail(`run it: ${result.outPath}   ·   state lands in ./${project.config.name}.data`);
    io.step("ok", "deploy files", written.dir, { final: true });
    io.detail(`${written.files.join(" · ")}   ·   how to use them: docs/standalone.md`);
  } else {
    io.detail(`run it: ${result.outPath}   ·   state lands in ./${project.config.name}.data`);
    io.step("ok", "built", `${result.outPath} · ${mb}`, { final: true });
  }
}

type SproutdBuild = {
  dir: string;
  files: string[];
  moduleSha: string;
  moduleBytes: number;
  changed: boolean;
  info: SproutdBuildInfo;
};

/** The summary both compile paths print: the kit writes the same three files `writeSproutdLayout` does. */
function printSproutdBuild(
  built: SproutdBuild,
  configFile: string,
  hasAssets: boolean,
  io: CommandOutput,
  runIt: boolean,
) {
  const { info } = built;
  io.info("folder", `${built.dir}: ${built.files.join(", ")}${built.changed ? "" : " (module unchanged)"}`);
  io.info("module", `${(built.moduleBytes / 1024).toFixed(0)} KiB, sha256 ${built.moduleSha.slice(0, 16)}`);
  if (info.vars.env.length > 0)
    io.info(
      "vars",
      `${info.vars.env.join(", ")}: read from ${configFile} when sproutd serve starts (change one, no rebuild)`,
    );
  const baked = Object.keys(info.vars.baked);
  if (baked.length > 0)
    io.info("baked", `${baked.join(", ")}: not strings, so they are compiled in (a new value needs a new build)`);
  const kinds: Array<[string, string[]]> = [
    ["kv", info.bindings.kv],
    ["d1", info.bindings.d1],
    ["r2", info.bindings.r2],
    ["queues", info.bindings.queues],
    ["durable objects", info.bindings.durableObjects],
    ["services", info.bindings.services],
  ];
  const bound = kinds.filter(([, names]) => names.length > 0);
  if (bound.length > 0)
    io.info(
      "bindings",
      `${bound.map(([kind, names]) => `${kind}: ${names.join(", ")}`).join(" · ")} (compiled in; adding one needs a new build)`,
    );
  if (info.bindings.secrets.length > 0)
    io.info("secrets", `${info.bindings.secrets.join(", ")}: put them in .dev.vars or secrets.env beside module.so`);
  if (hasAssets)
    io.step(
      "warn",
      "assets",
      "sproutd serve has no edge program to serve static files yet; only what the worker reads through env.ASSETS is in the module",
    );
  io.step("ok", "built", `${info.name} for sproutd`, { final: true });
  if (!runIt) return;
  const shown = relative(process.cwd(), built.dir);
  io.note(`  run it: sproutd serve ${shown === "" ? "." : shown.startsWith("..") ? built.dir : shown}`);
}

/** Where `build --target sproutd` sends its report, for a caller that wants it elsewhere (`deploy --host --verbose`) or not at all. */
type BuildSink = {
  io: CommandOutput;
  runIt: boolean;
  /** The caller catches BuildFailed and prints its own ✗ line (deploy --host); otherwise the build prints and exits here. */
  callerPrints?: true;
  /** Called once, before the kit or the Zig it compiles with is downloaded: the caller says so, so a long wait does not look stuck. */
  downloading?: () => void;
  /** The folder is a project deploy --host staged: its bundle was checked when it was made, so it is not bundled again here. */
  staged?: true;
  /** Told which kit compiled the module, for the release's build.json. */
  onKit?: (kit: SproutdKit) => void;
};

/**
 * `build --target sproutd`: the module compiled with the sproutd compile kit (`--kit <dir | version>`) or, for operators,
 * against a sproutd checkout's generation (`--sproutd --generation`), and the folder `sproutd serve` reads: module.so, the
 * project's wrangler file and build.json (src/sproutd-layout.ts).
 */
async function buildSproutd(directory: string | undefined, args: string[], sink?: BuildSink) {
  const io = sink?.io ?? commandOutput();
  /** A failure of the compile: printed and exited here, or handed to the caller as a BuildFailed when it prints its own lines. */
  const stop = (code: 1 | 2, messages: string[], head = messages[0]!, details = messages.slice(1)): never => {
    if (sink?.callerPrints) throw new BuildFailed(head, details, code);
    if (code === 2) {
      for (const message of messages) writeErr(`${rose("✗")} ${message}`);
      process.exit(2);
    }
    return fail(messages.join("\n"));
  };
  const value = (name: string) => {
    const at = args.indexOf(name);
    if (at < 0) return undefined;
    const given = args[at + 1];
    if (given === undefined || given.startsWith("--")) usageError(`${name} needs a value`, SPROUTD_BUILD_USAGE);
    return given;
  };
  if (globalFlags().env !== undefined)
    fail(
      "build --target sproutd does not use --env: sproutd serve reads the wrangler file's top level and ignores its env sections",
    );
  const sproutd = value("--sproutd") ?? (process.env.SPROUTBOAT_SPROUTD || undefined);
  const generation = value("--generation") ?? (process.env.SPROUTBOAT_GENERATION || undefined);
  const kitSpec = value("--kit") ?? (process.env.SPROUTBOAT_SPROUTD_KIT || undefined);
  const archArg = value("--arch");
  const arch = parseSproutdArch(archArg);
  if (archArg !== undefined && arch === undefined)
    usageError(`unknown --arch "${archArg}": sproutd runs on x64 and arm64`, SPROUTD_BUILD_USAGE);
  if (arch !== undefined && kitSpec === undefined && (sproutd !== undefined || generation !== undefined))
    fail(
      "--arch picks the compile kit's architecture: the --sproutd --generation path links for its generation's target",
    );
  if (kitSpec !== undefined && (sproutd !== undefined || generation !== undefined))
    fail(
      [
        "build --target sproutd compiles with one path, not two: give either",
        "  --kit <dir | version>   the compile kit (or SPROUTBOAT_SPROUTD_KIT)",
        "  --sproutd <sproutd checkout> --generation <built generation directory>   the operator path",
      ].join("\n"),
    );
  if (kitSpec === undefined && (!sproutd || !generation))
    fail(
      [
        "build --target sproutd compiles the module with a sproutd compile kit, so it needs:",
        "  --kit <version>   downloads, verifies and caches the kit for that release (or SPROUTBOAT_SPROUTD_KIT), e.g. --kit 2026.12.22",
        "  --kit <dir>       a kit you have already unpacked",
        "operators can still compile against a checkout: --sproutd <checkout> --generation <dir> (or SPROUTBOAT_SPROUTD and SPROUTBOAT_GENERATION)",
      ].join("\n"),
    );
  let kit: SproutdKit | undefined;
  if (kitSpec !== undefined) {
    try {
      kit = await resolveSproutdKit(kitSpec, {
        arch,
        log: (line) => io.detail(`  ${line}`),
        onDownload: () => sink?.downloading?.(),
      });
    } catch (error) {
      // deploy --host prints the head on its ✗ line and the reason under it, so the reason is a detail too.
      const reason = error instanceof Error ? error.message : String(error);
      stop(1, [reason], "no compile kit", [reason]);
    }
  }
  let kitBun: KitBun | undefined;
  if (kit !== undefined) {
    const wanted = kitBunVersion(kit.dir);
    try {
      kitBun = await resolveKitBun(wanted, {
        cacheRoot: kitCacheRoot(),
        onDownload: () => {
          io.detail(`  downloading Bun ${wanted} for the kit (about 30 MB, once)`);
          sink?.downloading?.();
        },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      stop(1, [reason], `no Bun ${wanted} for the kit`, [reason]);
    }
  }
  // Both compile paths run readProject, so the kit sees the same capability rules (#89) and legacy-env scan as a checkout build.
  const project = sink?.staged ? await readProjectConfig(directory) : await readProject(directory);
  if (kit !== undefined) sink?.onKit?.(kit);
  const refusal = checkWranglerFile(project.configFile, project.dialect, kit !== undefined);
  if (refusal) fail(refusal);
  const name = project.config.name;
  const outDir = resolve(value("--out") ?? resolve(project.directory, "dist"));
  const assetsDir = project.config.assets?.directory;
  if (assetsDir !== undefined && servedWith(resolve(project.directory, assetsDir), outDir))
    fail(
      `${value("--out") === undefined ? "the default --out, dist," : `--out ${value("--out")}`} is in assets.directory "${assetsDir}": module.so, build.json and the wrangler file would be served with the assets. Pass --out <dir> outside it, for example --out .sproutboat/sproutd`,
    );
  let built: SproutdBuild;
  if (kit !== undefined) {
    // x64 keeps the line it always had; arm64 says so.
    io.info("target", `sproutd (kit ${kit.manifest.version}${kit.arch === "arm64" ? `, ${archLabel(kit.arch)}` : ""})`);
    const wrangler = resolve(project.directory, project.configFile);
    // The kit compiles the project itself, so its wrangler file is an input beside the emitted unit (see kitInputDigest).
    const bun = kitBun!;
    io.detail(`  kit Bun   ${bun.version} (${bun.source}: ${bun.path})`);
    const digest = await kitInputDigest(directory, name, kit, wrangler, bun);
    if (digest !== undefined && reusableModule(outDir, digest) !== undefined) {
      built = await readKitBuild(outDir).catch((error: Error) => stop(1, [error.message], "no build report"));
      io.step("ok", "compiled", "inputs unchanged · module.so reused");
      io.detail(`reused module.so from ${built.dir}; delete it to rebuild`);
    } else {
      if (needsZigDownload(kit.manifest.version, process.env, homedir(), kit.arch)) {
        io.detail(
          "  the first compile downloads about 455 MB of Zig and can take a few minutes; later builds reuse the kit's cache",
        );
        sink?.downloading?.();
      }
      const started = Date.now();
      const result = runKitCompile(kit, { wrangler, out: outDir, bun: bun.path });
      const elapsedMs = Date.now() - started;
      if (result.code === 2) {
        const refusals = parseKitRefusals(result.stderr);
        const lines =
          refusals.length > 0
            ? refusals
            : [{ field: "compile", reason: (result.stderr.trim() || result.stdout.trim()).slice(-2000) || "refused" }];
        const messages = lines.map((entry) => `${entry.field}: ${entry.reason}`);
        // Only a Bun other than the generation's (SPROUTBOAT_KIT_BUN) can still cause this; say so beside the refusal.
        const wanted = kitBunVersion(kit.dir);
        if (bun.version !== wanted && lines.some((entry) => entry.field === "abi"))
          messages.push(
            `the kit's generation was built with Bun ${wanted}, and this compile ran Bun ${bun.version} (${KIT_BUN_ENV}): unset it, or point it at a Bun ${wanted}`,
          );
        stop(2, messages);
      }
      if (result.code !== 0) {
        const tail = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-6);
        const zigHint = kitZigHint(kit.manifest.version, process.env, homedir(), kit.arch);
        if (zigHint !== undefined) tail.push(zigHint);
        stop(
          1,
          [`the kit's compile failed (exit ${result.code})${tail.join("") === "" ? "" : `:\n${tail.join("\n")}`}`],
          `compile failed (exit ${result.code})`,
          tail.join("") === "" ? [] : tail,
        );
      }
      const compatNotes = kitCompatNotes(result.stderr);
      built = await readKitBuild(outDir, result.stdout).catch((error: Error) =>
        stop(1, [error.message], "no build report"),
      );
      // The kit links for its manifest's target; a module.so for another machine is never copied to a box or reported as built.
      const wrongArch = await moduleArchRefusal(outDir, kit.arch);
      if (wrongArch !== undefined) stop(1, [wrongArch], "module for the wrong architecture", [wrongArch]);
      // Record what the kit reported writing, not a re-read of module.so: another build into the same --out can replace it
      // between the two. An input edited and reverted inside the compile window still matches, and cannot be caught here.
      if (digest !== undefined && (await kitInputDigest(directory, name, kit, wrangler, bun)) === digest)
        recordBuiltModule(
          outDir,
          digest,
          { path: resolve(outDir, MODULE_FILE), sha256: built.moduleSha, bytes: built.moduleBytes },
          CLI_VERSION,
        );
      io.step("ok", "compiled", formatSeconds(elapsedMs));
      for (const note of compatNotes) io.info("compat", note.replace(/^compat:\s*/i, ""), { always: true });
    }
  } else {
    const info = sproutdBuildInfo(project.config);
    const compiled = resolve(tmpdir(), `sproutboat-${name}-${process.pid}.so`);
    io.info("target", `sproutd (module.so against ${resolve(generation!)})`);
    const started = Date.now();
    try {
      const result = await compileModule({
        project: name,
        emit: async () => {
          const unit = await emitStandaloneUnit(directory, [], sproutdModuleConfig);
          return unit.generatedPath;
        },
        sproutd: sproutd!,
        generation: generation!,
        out: compiled,
        bun: process.versions.bun ? process.execPath : (Bun.which("bun") ?? "bun"),
        cacheDir: outDir,
      });
      const wranglerText = await readFile(resolve(project.directory, project.configFile), "utf8");
      const written = await writeSproutdLayout({
        outDir,
        modulePath: result.modulePath,
        wranglerText,
        wranglerName: project.configFile,
        info,
      });
      if (result.reused) {
        io.step("ok", "compiled", "inputs unchanged · module.so reused");
        io.detail(`reused module.so from ${written.dir}; delete it to rebuild`);
      } else {
        io.step("ok", "compiled", formatSeconds(Date.now() - started));
      }
      built = { ...written, info };
    } catch (error) {
      if (error instanceof CloudError) fail(error.message);
      throw error;
    } finally {
      await rm(compiled, { force: true });
    }
  }
  printSproutdBuild(built, project.configFile, project.config.assets !== undefined, io, sink?.runIt ?? true);
}

const SPROUTD_BUILD_USAGE =
  "build --target sproutd [--out <dir>] [--kit <dir | version>] [--arch x64 | arm64] [--sproutd <checkout> --generation <dir>] [project-dir]";

/** `build --emit-only`: stop after writing `sprout.generated.js` and print its path. Every check still fails the build;
 * no compiler, SQLite or BearSSL is acquired. */
async function emitOnly(
  directory: string | undefined,
  target: BuildTarget,
  standalone: boolean,
  verbosity: Verbosity = "normal",
) {
  const io = commandOutput(verbosity);
  const project = await readProject(directory);
  io.info("target", `${standalone ? "standalone " : ""}${target}, no native compile`);
  let generatedPath: string;
  try {
    const input = {
      projectDir: project.directory,
      config: project.config,
      sourcePath: project.sourcePath,
      source: project.bundle.code,
      target,
    };
    ({ generatedPath } = standalone ? await emitStandalone(input) : await emitGenerated(input));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  io.step("ok", "emitted", generatedPath, { final: true });
}

/** The standalone source unit the Cloud compile starts from, and whether the assets went into the module and why. */
async function emitStandaloneUnit(
  directory: string | undefined,
  /** Stored secrets the config does not declare: bound anyway, as Cloudflare binds every secret of a Worker. */
  extraSecrets: readonly string[] = [],
  /** The config the module is compiled from, when it is not the project's as read (`build --target sproutd`: string vars become environment-backed). */
  moduleConfig?: (config: SproutboatConfig) => SproutboatConfig,
  /** Where to write the unit (a digest must not write into the project), and whether an error exits or throws. */
  options: { generatedPath?: string; throwing?: boolean } = {},
): Promise<{ generatedPath: string; assetBake?: AssetBakePlan }> {
  const project = await readProject(directory);
  if (extraSecrets.length > 0)
    project.config = { ...project.config, secrets: [...new Set([...(project.config.secrets ?? []), ...extraSecrets])] };
  if (moduleConfig) project.config = moduleConfig(project.config);
  try {
    const unit = await emitStandalone(
      {
        projectDir: project.directory,
        config: project.config,
        sourcePath: project.sourcePath,
        source: project.bundle.code,
        target: "linux-x86_64",
        generatedPath: options.generatedPath,
      },
      { forCloud: true },
    );
    const warning = unit.assetBake && assetBakeWarning(unit.assetBake);
    if (warning) writeErr(amber(`! ${warning}`));
    return unit;
  } catch (error) {
    if (options.throwing === true) throw error;
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/**
 * The kit build's inputs, or undefined on any doubt (the caller compiles as before). The unit is the source proxy: the kit
 * bundles the same project. It is emitted into the kit's cache, not into the project, and any error is "compile", never an
 * exit: the kit, not the CLI's emit, decides what this project needs (review 183).
 */
async function kitInputDigest(
  directory: string | undefined,
  project: string,
  kit: SproutdKit,
  wrangler: string,
  bun: KitBun,
): Promise<string | undefined> {
  const unitPath = resolve(kitCompileCache(kit.manifest.version, kit.arch), "digest", `${process.pid}.js`);
  try {
    const unit = await emitStandaloneUnit(directory, [], sproutdModuleConfig, {
      generatedPath: unitPath,
      throwing: true,
    });
    return moduleInputDigest({
      cliVersion: CLI_VERSION,
      project,
      unit: unit.generatedPath,
      target: { kind: "kit", version: kit.manifest.version, dir: kit.dir },
      files: { wrangler },
      splitKb: linkSplitKb(),
      // The kit runs its compile, and Porffor, on this Bun, so its version is an input of the module.
      bun: { path: bun.path, version: bun.version },
      env: process.env,
    });
  } catch {
    return undefined;
  } finally {
    await rm(unitPath, { force: true });
  }
}

const DEV_USAGE =
  "dev [project-dir] [--port <n>] [--ip <address>] [--no-watch] [-e, --env <name>] [--env-file <file>]... [--verbose | -q]";

async function dev(args: string[], verbosity: Verbosity = "normal") {
  let directory: string | undefined;
  let portArg: string | undefined;
  let host: string | undefined;
  // --env and --env-file are global flags, already taken out of `args` (global-flags.ts).
  const envName = globalFlags().env;
  const envFiles = globalFlags().envFiles.map((file) => resolve(file));
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (arg === "--no-watch") continue;
    if (arg === "--port") {
      const value = args[at + 1];
      if (value === undefined || value.startsWith("--")) usageError(`${arg} needs a value`, DEV_USAGE);
      at += 1;
      portArg = value;
    } else if (arg === "--ip") {
      const value = args[at + 1];
      if (value === undefined || value.startsWith("--")) usageError(`${arg} needs a value`, DEV_USAGE);
      at += 1;
      host = value;
    } else if (!arg.startsWith("--") && directory === undefined) directory = arg;
  }
  const port = Number(portArg ?? 8787);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) usageError(`invalid --port: ${portArg}`, DEV_USAGE);
  if (host !== undefined && !isIP(host) && host !== "localhost")
    usageError(`invalid --ip: ${host} (an IPv4 or IPv6 address, or localhost)`, DEV_USAGE);
  if (envName !== undefined && !/^[A-Za-z0-9_-]+$/.test(envName))
    usageError("--env takes a name (letters, digits, - and _)", DEV_USAGE);
  for (const file of envFiles) if (!existsSync(file)) fail(`env file not found: ${file}`);
  const project = await readProject(directory);
  await refreshProjectTypes(project.directory, project.config, verbosity);
  commandOutput(verbosity).step("wait", "building", project.config.name);
  try {
    await runDev({
      projectDir: project.directory,
      config: project.config,
      sourcePath: project.sourcePath,
      source: project.bundle.code,
      port,
      host,
      envFiles,
      envName,
      requiredSecrets: project.dialect === "wrangler" && project.config.secrets !== undefined,
      watch: !args.includes("--no-watch"),
      verbosity,
      // Re-read from disk on every rebuild: the point of watching is that the
      // files changed, so the bundle captured at startup is stale by definition.
      rebuild: async () => {
        const next = await readProject(directory);
        await refreshProjectTypes(next.directory, next.config, verbosity);
        return { config: next.config, sourcePath: next.sourcePath, source: next.bundle.code };
      },
    });
  } catch (cause) {
    failWith(devFailure(cause instanceof Error ? cause : new Error(String(cause))));
  }
}

async function run(args: string[]) {
  const result = parseRunArgs(args);
  if ("error" in result) usageError(result.error, RUN_USAGE);
  // --env-file is a global flag, already taken out of `args` (global-flags.ts).
  result.args.envFiles.unshift(...globalFlags().envFiles);
  let plan;
  try {
    plan = await planRun(result.args, {
      cwd: process.cwd(),
      inherited: environment().app,
      config: globalFlags().config,
    });
  } catch (error) {
    if (error instanceof RunError || error instanceof EnvFileError || error instanceof MissingSecretsError)
      fail(error.message);
    throw error;
  }
  for (const warning of plan.warnings) writeErr(amber(`! ${warning}`));
  for (const line of plan.summary) console.log(dim(line));
  if (result.args.check) {
    console.log(ok(`ready to launch ${basename(plan.binary)} (not started: --check)`));
    return;
  }
  console.log(ok(`launching ${plan.binary}`));
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([plan.binary], { env: plan.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  } catch (error) {
    return failWith(
      await launchFailure(plan.binary, error instanceof Error ? error : new Error(String(error)), process.cwd()),
    );
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  const code = await child.exited;
  // @types/bun 1.4.5 types signalCode as a signal name or a number.
  const signal = child.signalCode;
  const byName = new Map<unknown, number>(Object.entries(osConstants.signals));
  const signalNumber =
    signal === null ? undefined : (byName.get(signal) ?? (Number.isInteger(signal) ? Number(signal) : undefined));
  process.exit(signalNumber === undefined ? code : 128 + signalNumber);
}

function writeLoginLines(lines: readonly LoginLine[]): void {
  for (const line of lines) {
    if (line.stream === "err") writeErr(line.text);
    else process.stdout.write(`${line.text}\n`);
  }
}

async function logout(args: string[]) {
  const { apiUrl, account, target } = await parseLoginArgs(args);
  await printTarget(target);
  await guard(() => ensureLoginStore(terminalIo()));
  if ((await savedProfile(apiUrl))?.kind === "cloud") {
    const outcome = await guard(() => cloudLogout(apiUrl, account));
    if (outcome.kind === "none") {
      console.log(`no stored login for ${account ? `the team "${account}" on ` : ""}${apiUrl}`);
      return;
    }
    writeLoginLines(
      formatLogout(
        {
          slug: outcome.slug,
          host: endpointHost(apiUrl),
          keyName: outcome.keyName,
          server: outcome.server,
          remaining: outcome.remaining,
          envToken: Boolean(envToken(environment().cli)),
          removedFrom: removedFromValue(outcome.store),
        },
        { color: colorEnabled },
      ),
    );
    return;
  }
  const result = await guard(() => forgetToken(apiUrl));
  if (!result.removed) {
    console.log(`no stored credential for ${apiUrl}`);
    return;
  }
  console.log(ok(`forgot the credential for ${apiUrl}`));
  if (result.activeApiUrl === undefined)
    console.log(dim("no active endpoint remains: the next command falls through to the default"));
}

const PROFILE_USAGE = "profile <list | use <name> | team <slug>>";

async function profile(args: string[]) {
  const sub = args[0] ?? "list";
  if (sub === "use") {
    const name = args[1];
    if (!name || args.length > 2) usageError("profile use needs a profile name", PROFILE_USAGE);
    refuseFileAddress({ usesUrl: false });
    await guard(() => ensureLoginStore(terminalIo()));
    if (!(await guard(() => useProfile(name)))) {
      const known = (await listProfiles()).map((entry) => entry.name);
      fail(
        `no profile named "${name}"${known.length > 0 ? ` (profiles: ${known.join(", ")})` : ""}; create it with \`sproutboat login --profile ${name}\``,
      );
    }
    console.log(ok(`${name} is now the default profile`));
    return;
  }
  if (sub === "team") {
    const slug = args[1];
    if (!slug || args.length > 2) usageError("profile team needs a team", PROFILE_USAGE);
    refuseFileAddress({ usesUrl: false });
    await guard(() => ensureLoginStore(terminalIo()));
    const name = globalFlags().profile ?? (await activeProfileName());
    if (name === undefined) fail("no profile stored; run `sproutboat login`");
    const outcome = await guard(() => setDefaultTeam(name, slug));
    if (outcome === "no-profile") {
      const known = (await listProfiles()).map((entry) => entry.name);
      fail(
        `no profile named "${name}"${known.length > 0 ? ` (profiles: ${known.join(", ")})` : ""}; create it with \`sproutboat login --profile ${name}\``,
      );
    }
    if (outcome === "no-team") {
      const stored = (await listProfiles()).find((entry) => entry.name === name)?.profile;
      const teams = Object.keys(stored?.teams ?? {});
      fail(
        `the profile "${name}" has no stored team "${slug}"${teams.length > 0 ? ` (teams: ${teams.join(", ")})` : ""}`,
      );
    }
    console.log(
      formatStep(
        { mark: "ok", step: "saved", value: `default team ${slug}` },
        { verbosity: "normal", color: colorEnabled },
      ),
    );
    return;
  }
  if (sub !== "list" || args.length > 1) usageError(`profile: unknown subcommand "${sub}"`, PROFILE_USAGE);
  const entries = await listProfiles();
  if (entries.length === 0) {
    console.log("no profiles stored; run `sproutboat login`");
    return;
  }
  const rows = entries.map(({ name, active, profile: stored }) => {
    const teams = Object.keys(stored.teams);
    const stores = new Set(
      Object.values(stored.teams).map((team) =>
        team.oldFile !== undefined ? "older CLI file" : (team.store ?? stored.store ?? "keychain"),
      ),
    );
    const place = stores.size === 1 ? [...stores][0]! : stores.size === 0 ? (stored.store ?? "-") : "mixed";
    const unchecked = stored.unchecked === true || Object.values(stored.teams).some((team) => team.unchecked === true);
    const store = unchecked ? `${place}, not checked yet` : place;
    return {
      name,
      marker: active ? "*" : " ",
      endpoint: endpointHost(stored.apiUrl),
      teams: teams.length > 0 ? teams.join(", ") : "-",
      store,
    };
  });
  const nameWidth = Math.max(4, ...rows.map((row) => row.name.length));
  const endpointWidth = Math.max(8, ...rows.map((row) => row.endpoint.length));
  const teamsWidth = Math.max(5, ...rows.map((row) => row.teams.length));
  console.log(
    dim(`  ${"NAME".padEnd(nameWidth)}  ${"ENDPOINT".padEnd(endpointWidth)}  ${"TEAMS".padEnd(teamsWidth)}  STORE`),
  );
  for (const row of rows) {
    console.log(
      `${row.marker} ${row.name.padEnd(nameWidth)}  ${row.endpoint.padEnd(endpointWidth)}  ${row.teams.padEnd(teamsWidth)}  ${row.store}`,
    );
  }
  console.log(dim("* is the default profile. Use --profile <name> for one command."));
}

function endpointHost(apiUrl: string): string {
  try {
    return new URL(apiUrl).host;
  } catch {
    return apiUrl;
  }
}

/** #79: who the stored keys belong to. Every stored team's key is checked against the Cloud in parallel, so this also
 * proves each token still works. */
async function whoami(args: string[]) {
  const { apiUrl, target, account: wanted } = await parseLoginArgs(args);
  const fromEnv = envToken(environment().cli);
  await printTarget(target);
  const host = endpointHost(apiUrl);
  const style = { color: colorEnabled };
  const writeLines = (lines: ReturnType<typeof formatWhoami>) => {
    for (const line of lines) {
      if (line.stream === "out") process.stdout.write(`${line.text}\n`);
      else writeErr(line.text);
    }
  };

  if (fromEnv) {
    try {
      await detectKind(apiUrl);
    } catch (error) {
      if (error instanceof NotCloudError) return fail(notCloudMessage(apiUrl));
      if (error instanceof CloudError) return failWith({ what: error.message });
      throw error;
    }
    let who;
    try {
      who = await fetchWhoami(apiUrl, fromEnv.token, true);
    } catch (error) {
      if (error instanceof KeyRefusedError) return failWith(refusedEnvKey(fromEnv.source, host));
      if (error instanceof CloudError) return failWith({ what: error.message });
      throw error;
    }
    writeLines(
      formatWhoami(
        [
          {
            team: who.slug,
            name: who.name,
            role: "",
            keyName: who.keyName || who.keyId,
            state: "ok",
            isDefault: false,
          },
        ],
        style,
        {
          email: who.person?.email,
          store: [`environment (${fromEnv.source}; the stored login is not used)`],
        },
      ),
    );
    return;
  }

  await guard(() => ensureLoginStore(terminalIo()));
  const saved = await savedProfile(apiUrl);
  if (!saved) return failWith({ what: "not logged in", next: "sproutboat login" });
  if (saved.kind !== "cloud") return fail(notCloudMessage(apiUrl));

  type Entry = {
    slug: string;
    name: string;
    token?: string;
    role: string;
    keyName: string;
    keyId: string;
    store: "keychain" | "file";
    oldFile?: string;
    unchecked: boolean;
    insecure: boolean;
    isDefault: boolean;
    tokenError?: string;
  };
  const entries: Entry[] = [];
  const storedTeams = Object.entries(saved.teams);
  if (storedTeams.length > 0) {
    const defaultTeam = saved.team ?? storedTeams[0]![0];
    for (const [slug, team] of storedTeams) {
      if (wanted !== undefined && slug !== wanted) continue;
      let token: string | undefined;
      let tokenError: string | undefined;
      try {
        token = await storedTeamToken(apiUrl, slug);
      } catch (error) {
        if (error instanceof KeyStoreError) tokenError = error.message;
        else throw error;
      }
      entries.push({
        slug,
        name: team.name,
        token,
        role: team.role,
        keyName: team.keyName,
        keyId: team.keyId,
        store: team.store ?? saved.store ?? "keychain",
        oldFile: team.oldFile,
        unchecked: team.unchecked === true,
        insecure: team.insecure ?? saved.insecure ?? false,
        isDefault: slug === defaultTeam,
        tokenError,
      });
    }
    if (entries.length === 0)
      return failWith({
        what: `not logged in to the team "${wanted}"`,
        next: `sproutboat login --account ${wanted}`,
      });
  } else {
    let token: string | undefined;
    let tokenError: string | undefined;
    try {
      token = await storedProfileToken(apiUrl);
    } catch (error) {
      if (error instanceof KeyStoreError) tokenError = error.message;
      else throw error;
    }
    entries.push({
      slug: wanted ?? saved.team ?? "",
      name: "",
      token,
      role: "",
      keyName: "",
      keyId: "",
      store: saved.store ?? "keychain",
      unchecked: saved.unchecked === true,
      insecure: saved.insecure ?? false,
      isDefault: true,
      tokenError,
    });
  }

  const unchecked = entries.filter((entry) => entry.unchecked);
  const checked = await Promise.all(
    entries.map(async (entry): Promise<{ team: WhoamiTeam; email?: string }> => {
      if (entry.token === undefined) {
        return {
          team: {
            team: entry.slug || wanted || saved.team || "unknown team",
            name: entry.name,
            role: entry.role,
            keyName: displayKeyName(entry.keyName, entry.keyId),
            state: "missing",
            isDefault: entry.isDefault,
          },
        };
      }
      try {
        const who = await fetchWhoami(apiUrl, entry.token, false);
        entry.unchecked = false;
        return {
          team: {
            team: entry.slug || who.slug,
            name: who.name,
            role: entry.role,
            keyName: displayKeyName(who.keyName || entry.keyName || who.keyId, who.keyId || entry.keyId),
            state: "ok",
            isDefault: entry.isDefault,
          },
          email: who.person?.email,
        };
      } catch (error) {
        if (error instanceof EndpointRedirectError) return failWith({ what: error.message });
        if (!(error instanceof CloudError)) throw error;
        return {
          team: {
            team: entry.slug || wanted || saved.team || "unknown team",
            name: entry.name,
            role: entry.role,
            keyName: displayKeyName(entry.keyName, entry.keyId),
            state: error instanceof KeyRefusedError ? "refused" : "unreachable",
            isDefault: entry.isDefault,
          },
        };
      }
    }),
  );
  const teams = checked.map((result) => result.team);
  const firstOk = checked.find((result) => result.team.state === "ok");
  const answered = unchecked.filter((entry) => !entry.unchecked);
  if (answered.length > 0)
    await markChecked(apiUrl, storedTeams.length > 0 ? answered.map((entry) => entry.slug) : undefined);

  if (teams.length === 1 && teams[0]!.state === "refused") return failWith(refusedKey(teams[0]!.team, host));
  const storeLine = storeLines(
    entries.map((entry) => ({
      slug: entry.slug.length > 0 ? entry.slug : undefined,
      store: entry.store,
      item: secretItemName(apiUrl, entry.slug.length > 0 && storedTeams.length > 0 ? entry.slug : undefined),
      oldFile: entry.oldFile,
      unchecked: entry.unchecked,
    })),
    loginStoreFilePath(),
  );
  writeLines(formatWhoami(teams, style, { email: firstOk?.email, store: storeLine }));
  if (teams.some((team) => team.state !== "ok")) process.exitCode = 1;
}

function deployVerbosity(args: string[]): Verbosity {
  const loud = args.includes("--verbose");
  const hushed = args.includes("-q") || args.includes("--quiet");
  if (loud && hushed)
    usageError(
      "deploy: --verbose and -q cannot be used together: one adds detail, the other removes it",
      usageOf("deploy"),
    );
  return loud ? "verbose" : hushed ? "quiet" : "normal";
}

async function deploy(args: string[]) {
  if (hasHostFlag(args)) return hostCommand("deploy", args);
  const stray = hostOnlyFlag("deploy", args);
  if (stray !== undefined)
    usageError(`${stray} belongs to --host, which deploys to your own server`, usageOf("deploy"));
  const verbosity = deployVerbosity(args);
  const outputFlags = new Set(["--verbose", "-q", "--quiet"]);
  args.splice(0, args.length, ...args.filter((arg) => !outputFlags.has(arg)));
  const flags = takeFlags(args, DEPLOY_FLAGS, usageOf("deploy"));
  refuseLegacyEnv(args);
  await refuseWhileLegacyDiffers(args.find((arg) => !arg.startsWith("--")));
  await refuseLegacyHandlerEarly(args.find((arg) => !arg.startsWith("--")));
  if (flags["--prepare-out"] !== undefined) return prepareOut(args, resolve(flags["--prepare-out"]));
  const dryRun = args.includes("--dry-run");
  const { apiUrl: targetUrl, target } = await resolveApiUrl(flags["--api-url"]);
  const headerShown = await printTarget(target, { verbosity });
  await requireCloud(targetUrl, dryRun);
  await guard(() => deployCloud(args, targetUrl, flags, { verbosity, headerShown }));
}

const LOGIN_USAGE = "login [--api-url <url>] [--token <token>] [--account <team>] [--insecure-storage]";

async function parseLoginArgs(args: string[], options: { allowNewProfile?: boolean } = {}) {
  let token: string | undefined;
  let account: string | undefined;
  let insecureStorage = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--insecure-storage") {
      insecureStorage = true;
      continue;
    }
    const value = args[index + 1];
    if ((arg === "--token" || arg === "--account") && (!value || value.startsWith("--")))
      usageError(`${arg} needs a value`, LOGIN_USAGE);
    if (arg === "--token") {
      token = value;
      index += 1;
    } else if (arg === "--account") {
      account = value;
      index += 1;
    } else usageError(`unexpected argument "${arg}"`, LOGIN_USAGE);
  }
  const { apiUrl, source, target } = await resolveApiUrl(undefined, { ...options, tokenFlag: token !== undefined });
  return { apiUrl, source, target, token, account, insecureStorage };
}

function reportSaved(saved: { profile: string; activeProfile: string; activeApiUrl: string }): void {
  console.log(dim(`  stored as the profile "${saved.profile}"`));
  if (saved.activeProfile !== saved.profile)
    console.log(
      dim(
        `  the default profile stays "${saved.activeProfile}" (${saved.activeApiUrl}); use --profile ${saved.profile}, or \`sproutboat profile use ${saved.profile}\``,
      ),
    );
}

async function login(args: string[]) {
  const {
    apiUrl,
    target,
    token: directToken,
    account,
    insecureStorage,
  } = await parseLoginArgs(args, {
    allowNewProfile: true,
  });
  await printTarget(target);
  await guard(async () => {
    await requireCloud(apiUrl);
    const migration = await ensureLoginStore(terminalIo(), { insecure: insecureStorage });
    // The migration already printed the plain-text warning when it saved keys in the file: say it once per run.
    await cloudLogin(apiUrl, directToken, account, insecureStorage, migration.fallback);
  });
}

const DEPLOY_FLAGS = [
  "--api-url",
  "--account",
  "--module",
  "--sproutd",
  "--generation",
  "--secrets-file",
  "--prepare-out",
] as const;
type DeployFlag = (typeof DEPLOY_FLAGS)[number];

function failCloud(error: CloudError): never {
  if (error.failure !== undefined) return failWith(error.failure);
  return fail(error.message);
}

function guardSync(step: () => void): void {
  try {
    step();
  } catch (error) {
    if (error instanceof CloudError) return failCloud(error);
    throw error;
  }
}

async function readSecretsFileOrFail(path: string) {
  try {
    return await readSecretsFile(path);
  } catch (error) {
    if (error instanceof CloudError) return failCloud(error);
    if (error instanceof EnvFileError) return fail(error.message);
    throw error;
  }
}

async function guard<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof CloudError) return failCloud(error);
    throw error;
  }
}

/** `usage` is the command's grammar, printed when a flag has no value. */
function takeFlags<Name extends string>(args: string[], names: readonly Name[], usage: string) {
  const values: { [flag in Name]?: string } = {};
  for (const name of names) {
    const at = args.indexOf(name);
    if (at < 0) continue;
    const value = args[at + 1];
    if (value === undefined || value.startsWith("--")) usageError(`${name} needs a value`, usage);
    values[name] = value;
    args.splice(at, 2);
  }
  return values;
}

/** The endpoint is a Sproutboat Cloud, or the command stops here: this CLI works with the Cloud only. A stored Cloud login is trusted without a request;
 * otherwise the endpoint is asked (GET /v1/config). An unreachable endpoint stops the command too, except for --dry-run. */
async function requireCloud(apiUrl: string, dryRun = false): Promise<void> {
  if (!envToken(environment().cli) && (await savedProfile(apiUrl))?.kind === "cloud") return;
  try {
    await detectKind(apiUrl);
  } catch (error) {
    if (error instanceof NotCloudError) return fail(error.message);
    if (dryRun && !(error instanceof EndpointRedirectError)) return;
    return fail(
      error instanceof CloudError ? error.message : `cannot reach ${apiUrl}; check the address and your network`,
    );
  }
}

function terminalWait(): Pick<CloudIo, "redraw" | "clearRedraw"> {
  if (!process.stdout.isTTY) return {};
  return {
    redraw: (line) => void process.stdout.write(`\r\x1b[2K${line}`),
    clearRedraw: () => void process.stdout.write("\r\x1b[2K"),
  };
}

async function confirmTeamDefault(question: string): Promise<boolean> {
  await banner?.beforePrompt();
  return promptConfirm(question, true, {
    ways: "use --account <team> to choose on every run",
    unavailable: { what: "confirming needs a terminal", next: "use --account <team>" },
  });
}

function deployIo(verbosity: Verbosity): CloudIo {
  const report = createCloudOutput(
    { verbosity, color: colorEnabled },
    { out: (line) => process.stdout.write(`${line}\n`), err: (line) => writeErr(line) },
  );
  return {
    log: (line) => console.log(line),
    warn: (line) => writeErr(line),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    openUrl: openInBrowser,
    sleep: (ms) => Bun.sleep(ms),
    choose: terminalIo().choose,
    confirm: confirmTeamDefault,
    color: colorEnabled,
    ...terminalWait(),
    report,
  };
}

function terminalIo(): CloudIo {
  return {
    log: (line) => console.log(line),
    warn: (line) => writeErr(line),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    openUrl: openInBrowser,
    sleep: (ms) => Bun.sleep(ms),
    choose: async (question, choices, ways = TEAM_CANCEL_WAYS) => {
      await banner?.beforePrompt();
      const picked = await promptList(question, choices, {
        ways,
        unavailable: teamChoiceFailure(choices),
      });
      return choices[picked] ?? choices[0]!;
    },
    confirm: confirmTeamDefault,
    color: colorEnabled,
    ...terminalWait(),
  };
}

async function cloudLogin(
  apiUrl: string,
  directToken: string | undefined,
  account: string | undefined,
  insecureStorage: boolean,
  warned = false,
) {
  if (directToken) {
    let stored;
    try {
      stored = await storeGivenKey(apiUrl, directToken, { insecure: insecureStorage });
    } catch (error) {
      if (error instanceof KeyRefusedError) failWith(refusedGivenKey(endpointHost(apiUrl)));
      throw error;
    }
    if (stored.fallback && !warned) writeLoginLines(formatPlaintextWarning(stored.keyPath, { color: colorEnabled }));
    console.log(ok(`saved the key for ${stored.slug} on ${apiUrl}`));
    return;
  }
  const cancel = () => {
    console.log("\nlogin cancelled");
    process.exit(130);
  };
  process.once("SIGINT", cancel);
  let done;
  try {
    done = await loginAndStore({
      apiUrl,
      io: terminalIo(),
      hostname: osHostname(),
      os: `${osPlatform()} ${osArch()}`,
      account,
      insecureStorage,
    });
  } finally {
    process.off("SIGINT", cancel);
  }
  if (done.fallback && !warned) writeLoginLines(formatPlaintextWarning(done.keyPath, { color: colorEnabled }));
  reportSaved(done);
  writeLoginLines(
    formatLoginComplete(
      {
        slug: done.slug,
        keyName: done.keyName,
        nextAccount: account && account !== done.slug ? account : undefined,
        savedValue: savedStoreValue(done.store, done.item),
      },
      { color: colorEnabled },
    ),
  );
}

/** `deploy --prepare-out <dir>`: the Cloud deploy up to its first network call, written to <dir> (src/prepare-out.ts).
 * The Cloud's builder runs this for a Git deploy; nothing here needs a team or a key. */
async function prepareOut(args: string[], outDir: string) {
  const directory = args.find((arg) => !arg.startsWith("--"));
  const project = await readProjectConfig(directory);
  const cfg = project.config;
  const name = cfg.name;
  if (!CLOUD_PROJECT_RE.test(name))
    fail(
      `"${name}" is not a valid Cloud app name (3 to ${APP_NAME_MAX} characters: lowercase letters, digits, dashes)`,
    );
  const services = cfg.services ?? [];
  guardSync(() => checkServiceBindings(name, services, cfg.compatibility_date));
  let cloudBindings!: CloudBindings;
  guardSync(() => {
    cloudBindings = mapCloudBindings(cfg, services.length);
    checkDurableObjectExports(cfg, project.directory);
  });
  for (const warning of cloudBindings.warnings) writeErr(amber(`! ${warning}`));
  const assets = cfg.assets ? await guard(async () => buildAssetBundle(project.directory, cfg.assets!)) : undefined;
  const { generatedPath, assetBake } = await emitStandaloneUnit(directory);
  writePrepareOut({
    outDir,
    project: name,
    generatedPath,
    cli: { version: CLI_VERSION },
    compatibilityDate: cfg.compatibility_date,
    cloudBindings,
    services,
    assets,
    workersDev: project.workersDev.enabled,
    limits: project.limits,
    requiredSecrets: project.dialect === "wrangler" ? (cfg.secrets ?? []) : [],
  });
  console.log(`app       ${bold(name)}`);
  console.log(`route     ${describePlatformName(project.workersDev, project.configFile, undefined)}`);
  console.log(
    `prepared  ${outDir} (${formatKiB(Bun.file(generatedPath).size)} of source${assets ? `, ${assets.files} asset files, ${assetBake ? describeAssetBake(assetBake) : "served by the edge"}` : ""})`,
  );
}

async function deployCloud(
  args: string[],
  apiUrl: string,
  flags: ReturnType<typeof takeFlags<DeployFlag>>,
  options: { verbosity: Verbosity; headerShown: boolean },
) {
  const { verbosity, headerShown } = options;
  const dryRun = args.includes("--dry-run");
  const io = deployIo(verbosity);
  const report = io.report!;
  const directory = args.find((arg) => !arg.startsWith("--"));
  const project = await readProjectConfig(directory);
  const name = project.config.name;
  if (!CLOUD_PROJECT_RE.test(name))
    fail(
      `"${name}" is not a valid Cloud app name (3 to ${APP_NAME_MAX} characters: lowercase letters, digits, dashes)`,
    );

  const account = flags["--account"] ?? project.account;
  let session: Awaited<ReturnType<typeof resolveSession>> | undefined;
  try {
    session = await resolveSession({
      apiUrl,
      io,
      account,
      env: environment().cli,
      login: async (hint) => {
        if (dryRun) throw new CloudError("not logged in (--dry-run does not start a login)");
        process.once("SIGINT", () => process.exit(130));
        return loginAndStore({ apiUrl, io, hostname: osHostname(), os: `${osPlatform()} ${osArch()}`, account: hint });
      },
    });
  } catch (error) {
    if (!dryRun || !(error instanceof CloudError) || error instanceof EndpointRedirectError) throw error;
    report.warn(`${error.message}; the plan below uses a placeholder team`);
  }
  const team = session?.slug ?? account ?? "<team>";
  const platformName = hostFor(name, team);
  const workersDev = project.workersDev;
  // `hosts` is what this deploy adds to the app's routes, `unroute` what it takes out: only the platform name, and never another route.
  const hosts = workersDev.enabled ? [platformName] : [];
  const unroute = workersDev.enabled ? [] : [platformName];

  let secretValues: Record<string, string> | undefined;
  const secretsFile = flags["--secrets-file"];
  if (secretsFile !== undefined) {
    const read = await readSecretsFileOrFail(resolve(secretsFile));
    for (const warning of read.warnings) report.warn(warning);
    secretValues = read.values;
  }
  // Every stored secret is bound, declared in the config or not (Cloudflare binds them all): the names the app holds now, and the ones this deploy sets.
  const declaredSecrets = project.config.secrets ?? [];
  const stored = session
    ? await storedSecretNames(
        {
          apiUrl,
          token: session.token,
          tokenFromEnv: session.source !== "stored login",
          team: session.slug,
          tokenSource: session.source,
        },
        name,
      )
    : { names: [], warning: undefined };
  if (stored.warning) report.warn(stored.warning);
  // Wrangler's secrets.required (wrangler.jsonc, wrangler.toml): a deploy that would leave one unset is refused, before anything is built or uploaded, with Wrangler's words.
  // The Cloud refuses the same deploy on its own (a Git push and the API never pass here), so with no listing (no login for a --dry-run, no secret:list) the deploy goes up and the answer comes from it.
  // The legacy sproutboat.jsonc keeps its list of declared secrets as a warning: there "secrets" says what to bind, not what the app cannot run without.
  const required = project.dialect === "wrangler" ? declaredSecrets : [];
  const fromFile = Object.keys(secretValues ?? {});
  if (session && !stored.warning) {
    const unset = missingRequiredSecrets(declaredSecrets, stored.names, fromFile);
    // --dry-run never fails on it (Wrangler's dry run skips the Worker lookup and adds the inherit bindings without checking them): it only warns.
    if (project.dialect === "wrangler" && unset.length > 0 && !dryRun)
      fail(requiredSecretsMessage(unset, stored.exists === false));
    for (const warning of unsetSecretWarnings(unset)) report.warn(warning);
  }
  // The legacy upload sets --secrets-file values only after the build, and the Cloud checks secrets.required when the build is accepted: a name held only by the file would be refused.
  // Only when the app's secrets are actually known: with no listing (no login, no secret:list) a name the app may already hold would be refused wrongly, so the Cloud answers.
  const refuseLateRequired = (why: string) => {
    if (!session || stored.warning || dryRun) return;
    const late = required.filter((secret) => fromFile.includes(secret) && !stored.names.includes(secret));
    if (late.length > 0)
      fail(
        `this deploy uses the legacy upload (${why}), which sets --secrets-file values only after the build, so the required secrets ${late.join(", ")} cannot come with it; ${stored.exists === false ? "this app does not exist yet, so change what forces the legacy upload (the Cloud needs a bundle builder) or set them once the app exists" : "set them first with `sproutboat secrets put <NAME>`, or change what forces the legacy upload"}`,
      );
  };
  const undeclared = [...new Set([...stored.names, ...Object.keys(secretValues ?? {})])].filter(
    (secret) => !declaredSecrets.includes(secret),
  );
  const cfg =
    undeclared.length > 0 ? { ...project.config, secrets: [...declaredSecrets, ...undeclared] } : project.config;
  const services = cfg.services ?? [];
  guardSync(() => checkServiceBindings(name, services, cfg.compatibility_date));
  let cloudBindings!: CloudBindings;
  guardSync(() => {
    cloudBindings = mapCloudBindings(cfg, services.length);
    checkDurableObjectExports(cfg, project.directory);
  });
  for (const warning of cloudBindings.warnings) report.warn(warning);

  const assets = project.config.assets ? buildAssetBundle(project.directory, project.config.assets) : undefined;
  // Regular deploys build in the Cloud from the bundled source. --module (a prebuilt module) and --sproutd with
  // --generation (compile here) are the operator paths; the Cloud refuses a module from a team key.
  let modulePath = flags["--module"];
  let assetBake: AssetBakePlan | undefined;
  // The unit is emitted before the summary below, so the "assets" line can say whether the files went into it. A dry run builds it too.
  let sourceUnit: string | undefined;
  // The one deploy format: the bundled module and Cloudflare-shaped metadata go up as they are and the Cloud emits and compiles them. The CLI's own
  // emit (`kind: "generated"`) stays for what a bundle cannot carry yet (a compatibility date the Cloud would raise, an over-size bundle)
  // and for a Cloud that has no bundle builder.
  let bundleUpload: BundleUpload | undefined;
  let legacyWhy: string | undefined;
  const compiled =
    modulePath === undefined && Boolean(flags["--sproutd"] ?? flags["--generation"] ?? process.env.SPROUTBOAT_SPROUTD);
  const fromSource = modulePath === undefined && !compiled;
  if (compiled) {
    modulePath = resolve(tmpdir(), `sproutboat-${name}-${process.pid}.so`);
    report.step("wait", "compiling", "module (sproutd)");
    await compileModule({
      project: name,
      emit: async () => {
        const unit = await emitStandaloneUnit(directory, undeclared);
        assetBake = unit.assetBake;
        return unit.generatedPath;
      },
      sproutd: flags["--sproutd"] ?? process.env.SPROUTBOAT_SPROUTD,
      generation: flags["--generation"] ?? process.env.SPROUTBOAT_GENERATION,
      out: modulePath,
      bun: process.versions.bun ? process.execPath : (Bun.which("bun") ?? "bun"),
    });
  } else if (modulePath !== undefined && !existsSync(modulePath)) fail(`no such module: ${modulePath}`);
  if (fromSource) {
    const full = await readProject(directory);
    const choice = chooseUpload({ config: full.config, code: full.bundle.code, secrets: secretValues });
    if (choice.kind === "bundle") bundleUpload = choice.upload;
    else {
      refuseLateRequired(choice.why);
      legacyWhy = choice.why;
      const hidden = hiddenObjectsWarning(full.config);
      if (hidden) report.warn(hidden);
      const unit = await emitStandaloneUnit(directory, undeclared);
      sourceUnit = unit.generatedPath;
      assetBake = unit.assetBake;
    }
  }

  report.head(name, team);
  const planInfo = (label: string, value: string) => report.info(label, value, { always: dryRun });
  if (!headerShown) planInfo("endpoint", apiUrl);
  planInfo("route", describePlatformName(workersDev, project.configFile, platformName));
  for (const line of describeDate(project.declaredDate)) planInfo("compat", line.replace(/^compat\s+/, ""));
  for (const line of describeLimits(project.limits, project.limitSources))
    planInfo("limits", line.replace(/^limits\s+/, ""));
  if (assets)
    planInfo(
      "assets",
      `${assets.files} files · ${assetBake ? describeAssetBake(assetBake) : bundleUpload ? "served by the edge, and read from the Cloud's asset store by a worker that asks for them" : "served by the edge (a prebuilt module carries its own)"}`,
    );
  for (const line of describeCloudBindings(cloudBindings)) planInfo("binding", line);
  if (undeclared.length > 0)
    planInfo(
      "secrets",
      `${undeclared.join(", ")} kept bound by the Cloud (stored on the app, not declared in the config)`,
    );
  if (services.length > 0)
    planInfo("services", services.map((entry) => `${entry.binding} -> ${entry.service}`).join(", "));
  if (secretValues) planInfo("secrets", `${Object.keys(secretValues).length} from ${secretsFile} (set, others kept)`);
  if (fromSource)
    planInfo(
      "build",
      bundleUpload
        ? "in the Cloud: your bundle and its metadata go up as they are, the Cloud emits and compiles them"
        : `in the Cloud, from your bundled source${legacyWhy ? ` (the legacy upload: ${legacyWhy})` : ""}`,
    );
  if (dryRun) {
    report.step("ok", "dry run", "nothing built or uploaded", { final: true });
    if (compiled) rmSync(modulePath!, { force: true });
    return;
  }
  const tokenFromEnv = session!.source !== "stored login";
  const noWait = args.includes("--no-wait");
  const printResult = async (result: {
    created: boolean;
    generation: number | undefined;
    url: string | undefined;
    routes: string[];
    applied: boolean | "skipped";
    buildId?: string;
    certificate?: CertOutcome;
  }) => {
    if (result.generation === undefined) {
      report.step("ok", "queued", `${apiUrl}/v1/builds/${result.buildId}`, { final: true });
      return;
    }
    if (result.applied === false) {
      fail(
        `generation ${result.generation} is saved but no host has applied it after 120 s; it applies when a host is available (check with: sproutboat whoami, or the dashboard)`,
      );
    }
    const cert = result.certificate && result.certificate.state !== "ready" ? result.certificate : undefined;
    const generation = result.generation;
    if (cert) {
      // The app is live, but its address fails the TLS handshake until the team certificate is installed: never present it as ready.
      const zone = cert.host.split(".").slice(1).join(".");
      const why =
        cert.state === "pending"
          ? `the HTTPS certificate for *.${zone} is still being issued (a new team's first one takes about 3 minutes; this deploy waited ${formatSeconds(cert.waitedMs)}); try the address again in a minute or two`
          : cert.state === "unchecked"
            ? `the HTTPS certificate could not be checked (${cert.error}); if the address fails the TLS handshake, try again in a few minutes`
            : `the HTTPS certificate for *.${zone} could not be issued${cert.error ? `: ${cert.error}` : ""}; the Cloud retries on its own`;
      report.step(
        "warn",
        "live",
        `${result.url ?? cert.host} · generation ${generation} · address not ready yet · ${why}`,
        { final: true },
      );
      return;
    }
    if (result.url) {
      report.step("ok", "live", `${result.url} · generation ${generation}`, { final: true });
      return;
    }
    // The routes the deploy read before it started can be stale by now (a build takes minutes), so ask the Cloud again.
    const routes = await listCloudRoutes(
      { apiUrl, token: session!.token, tokenFromEnv, team: session!.slug, tokenSource: session!.source },
      name,
    ).then(
      (live) => live.routes.map((entry) => entry.route),
      () => result.routes,
    );
    if (routes.length === 0) {
      report.step("warn", "live", `no public address · generation ${generation}`, { final: true });
    } else {
      report.step("ok", "live", `${routes.map((route) => `https://${route}`).join(", ")} · generation ${generation}`, {
        final: true,
      });
    }
  };
  if (fromSource) {
    const bundledBytes = bundleUpload
      ? Buffer.byteLength(bundleUpload.modules[0]!.content, "utf8")
      : Bun.file(sourceUnit!).size;
    report.step("ok", "bundled", `${entryLabel(cfg)} · ${formatKiB(bundledBytes)}`);
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    process.once("SIGINT", interrupt);
    try {
      const send = (input: { bundle: BundleUpload } | { sourcePath: string }) =>
        buildAndDeploy(
          {
            ...certWaitFromEnv(),
            apiUrl,
            token: session!.token,
            tokenFromEnv,
            team: session!.slug,
            tokenSource: session!.source,
            project: name,
            services,
            cloudBindings,
            compatibilityDate: cfg.compatibility_date,
            limits: project.limits,
            secrets: secretValues,
            requiredSecrets: required,
            hosts,
            unroute,
            ...input,
            cli: { version: CLI_VERSION },
            assets,
            noWait,
          },
          io,
          controller.signal,
        );
      let result: Awaited<ReturnType<typeof send>>;
      try {
        result = await send(bundleUpload ? { bundle: bundleUpload } : { sourcePath: sourceUnit! });
      } catch (error) {
        if (!(error instanceof BundleKindUnavailable) || bundleUpload === undefined) throw error;
        // An older Cloud, or one with no bundle builder yet: nothing was accepted, so the legacy upload goes ahead.
        report.warn(
          `this Cloud does not take a bundle upload (${error.message}); uploading the legacy generated source instead`,
        );
        refuseLateRequired(`this Cloud does not take a bundle upload: ${error.message}`);
        const unit = await emitStandaloneUnit(directory, undeclared);
        const warning = unit.assetBake && assetBakeWarning(unit.assetBake);
        if (warning) report.warn(warning);
        result = await send({ sourcePath: unit.generatedPath });
      }
      await printResult(result);
    } catch (error) {
      if (error instanceof Interrupted) {
        writeErr(error.message);
        process.exit(130);
      }
      throw error;
    } finally {
      process.off("SIGINT", interrupt);
    }
    return;
  }
  try {
    const result = await deployToCloud(
      {
        ...certWaitFromEnv(),
        apiUrl,
        token: session!.token,
        tokenFromEnv,
        team: session!.slug,
        tokenSource: session!.source,
        project: name,
        hosts,
        unroute,
        modulePath: modulePath!,
        assets,
        noWait,
        services,
        cloudBindings,
        compatibilityDate: cfg.compatibility_date,
        limits: project.limits,
        secrets: secretValues,
        requiredSecrets: required,
      },
      io,
    );
    await printResult(result);
  } finally {
    if (compiled) rmSync(modulePath!, { force: true });
  }
}

/** SPROUTBOAT_CERT_WAIT_MS / SPROUTBOAT_CERT_POLL_MS: how long a deploy waits for a new team's HTTPS certificate (default 180000 and 3000). 0 stops the wait. */
function certWaitFromEnv() {
  const read = (name: string) => {
    const value = Number(process.env[name]);
    return process.env[name] !== undefined && process.env[name] !== "" && Number.isFinite(value) && value >= 0
      ? value
      : undefined;
  };
  return { certWaitMs: read("SPROUTBOAT_CERT_WAIT_MS"), certPollMs: read("SPROUTBOAT_CERT_POLL_MS") };
}

/**
 * `deployments list | status | tail <id>`. A deployment is a build. `tail` follows a
 * build server-side and never cancels it, which is what a deploy detached with Ctrl-C needs.
 */
async function deployments(args: string[]) {
  const sub = args.shift();
  if (sub !== "list" && sub !== "status" && sub !== "tail")
    usageError(
      sub ? `deployments: unknown subcommand "${sub}"` : "deployments: missing subcommand",
      "deployments <list | status | tail <id>>",
    );
  const usage =
    sub === "list" ? DEPLOYMENTS_LIST_USAGE : sub === "status" ? DEPLOYMENTS_STATUS_USAGE : DEPLOYMENTS_TAIL_USAGE;
  let parsed: ReturnType<typeof parseDeploymentsArgs>;
  try {
    parsed = parseDeploymentsArgs(args, usage);
  } catch (error) {
    if (error instanceof DeploymentsUsageError) return usageError(error.message, error.usage);
    throw error;
  }
  const { positional, flags } = parsed;
  const id = positional[0];
  if (sub === "tail" && !id) usageError("deployments tail: missing <id>", usage);
  if (positional.length > (sub === "tail" ? 1 : 0)) usageError(`unexpected argument "${positional.at(-1)}"`, usage);
  const project = await readProjectConfig();
  const app = project.config.name;
  const { apiUrl: targetUrl } = await resolveApiUrl();
  await requireCloud(targetUrl);

  await guard(async () => {
    const credentials = await cloudCredentials(targetUrl, flags.account ?? project.account);
    if (sub === "tail") {
      // Ctrl-C only stops following: the build keeps going, and tail can be run again.
      const controller = new AbortController();
      let detached = false;
      process.once("SIGINT", () => {
        detached = true;
        controller.abort();
      });
      let view;
      try {
        view = await tailBuild(credentials, id!, terminalIo(), controller.signal);
      } catch (error) {
        if (detached || error instanceof Interrupted) {
          writeErr(`detached: the deployment keeps running; \`sproutboat deployments tail ${id}\` follows it again`);
          process.exit(130);
        }
        throw error;
      }
      console.log(tailSummary(view));
      if (view.state !== "ready") process.exitCode = 1;
      return;
    }
    if (sub === "status") {
      const live = await fetchLive(credentials, app);
      const { deployments: recent } = live ? await fetchDeployments(credentials, app, 1) : { deployments: [] };
      if (flags.json) console.log(JSON.stringify({ application: app, live, latest: recent[0] ?? null }, null, 2));
      else console.log(formatStatus(app, live, recent[0]));
      return;
    }
    const { deployments: recent } = await fetchDeployments(credentials, app, flags.limit);
    if (flags.json) console.log(JSON.stringify(recent, null, 2));
    else console.log(recent.length ? recent.map(formatDeployment).join("\n\n") : `no deployments of ${app} yet`);
  });
}

async function versions(args: string[]) {
  const sub = args[0];
  if (sub !== "list" && sub !== "view") {
    usageError(
      sub ? `versions: unknown subcommand "${sub}"` : "versions: missing subcommand",
      "versions <list | view <version-id>> [project-dir]",
    );
  }
  return failWith(cloudNoVersions("versions"));
}

/** `deploy --host` and `rollback --host`: straight to one server over the user's own ssh (src/host-deploy.ts). */
async function hostCommand(command: "deploy" | "rollback", args: string[]) {
  const parsed = parseHostArgs(command, args, globalFlags());
  if ("error" in parsed) usageError(`${command}: ${parsed.error}`, usageOf(command));
  const project = await readProjectConfig(parsed.directory);
  // --host always compiles with a kit, which reads a wrangler.toml too.
  const refusal = checkWranglerFile(project.configFile, project.dialect, true);
  if (refusal) fail(refusal);
  const io = createHostIo(
    { verbosity: parsed.verbosity, color: colorEnabled },
    { out: (line) => console.log(line), err: (line) => writeErr(line) },
  );
  let transport: Awaited<ReturnType<typeof openSsh>> | undefined;
  try {
    // Before the box is reached: no file of a build may go out with the assets.
    if (command === "deploy") {
      const assets = assetsPathForHost(project.config.assets?.directory);
      const refusal = assets === undefined ? undefined : hostAssetsRefusal(project.directory, assets);
      if (refusal !== undefined) throw new HostError(refusal);
    }
    transport = await openSsh(parsed.host);
    const box = sshBox(transport);
    const interrupted = async () => {
      await transport?.close();
      writeErr(
        `${rose("✗")} interrupted: a release that was already linked may be live; \`sproutboat rollback --host ${parsed.host}\` goes back`,
      );
      process.exit(130);
    };
    process.once("SIGINT", interrupted);
    process.once("SIGTERM", interrupted);
    const code = await runHost(parsed, project, box, io);
    if (code !== 0) process.exitCode = code;
  } catch (error) {
    if (error instanceof Reported) {
      process.exitCode = error.exitCode;
      return;
    }
    if (error instanceof HostError || error instanceof SshError) fail(error.message);
    throw error;
  } finally {
    await transport?.close();
  }
}

async function runHost(
  parsed: HostArgs,
  project: Awaited<ReturnType<typeof readProjectConfig>>,
  box: ReturnType<typeof sshBox>,
  hostIo: HostIo,
) {
  const name = project.config.name;
  const base = { host: parsed.host, name, force: parsed.force, probePath: parsed.probePath };
  const clock = { now: () => new Date(), sleep: (ms: number) => Bun.sleep(ms) };
  if (parsed.command === "rollback") {
    if (parsed.list) {
      await listOnHost({ host: parsed.host, name }, { box, io: hostIo });
      return 0;
    }
    const done = await rollbackOnHost({ ...base, to: parsed.to, wait: !parsed.noWait }, { box, io: hostIo, clock });
    return done.exitCode;
  }
  const assets = assetsPathForHost(project.config.assets?.directory);
  const outcome = await deployToHost(
    {
      ...base,
      dryRun: parsed.dryRun,
      wait: !parsed.noWait,
      kit: parsed.kit,
      build: parsed.build,
      toml: project.configFile.endsWith(".toml"),
      git: await gitInfo(project.directory),
      localOnly: projectBlocksBoxBuild({ assetsOnly: project.config.main === ASSETS_ONLY_MAIN, assets }),
      required: project.dialect === "wrangler" ? (project.config.secrets ?? []) : [],
    },
    {
      box,
      io: hostIo,
      clock,
      stage: () => stageForBox(parsed.directory, project, assets),
      build: localHostBuild({
        projectDir: project.directory,
        directory: parsed.directory,
        assets,
        io: hostIo,
        compile: buildSproutd,
      }),
    },
  );
  return outcome.exitCode;
}

/**
 * The project as the box compiles it: the bundle (capability rules and legacy-env scan as in a local build), the wrangler file,
 * and the copy of both that the release keeps in .sproutboat/bundle/. An assets-only project has no bundle, so no stage.
 */
async function stageForBox(
  directory: string | undefined,
  project: Awaited<ReturnType<typeof readProjectConfig>>,
  assets: string | undefined,
): Promise<StagedProject | undefined> {
  if (project.config.main === ASSETS_ONLY_MAIN) return undefined;
  const built = await readProject(directory);
  const root = await mkdtemp(resolve(tmpdir(), "sproutboat-box-"));
  let staged: StagedWrangler;
  const code = Buffer.from(built.bundle.code);
  try {
    const wrangler = await readFile(resolve(project.directory, project.configFile), "utf8");
    try {
      staged = stagedWrangler(project.configFile, wrangler);
    } catch (error) {
      throw new HostError(error instanceof Error ? error.message : String(error));
    }
    const clash = stagedNameClash(assets, staged.name);
    if (clash !== undefined) throw new HostError(clash);
    for (const dir of [root, resolve(root, KEPT_DIR)]) {
      await mkdir(dir, { recursive: true });
      await writeFile(resolve(dir, BUNDLE_PATH), code);
      await writeFile(resolve(dir, staged.name), staged.text);
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  return {
    source: {
      buildDir: root,
      files: [staged.name, BUNDLE_PATH, KEPT_DIR],
      project: assets === undefined ? undefined : { dir: project.directory, paths: [assets] },
    },
    bundle: bundleRecord({
      main: BUNDLE_PATH,
      wrangler: staged.name,
      sha256: new Bun.CryptoHasher("sha256").update(code).digest("hex"),
    }),
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

async function rollback(args: string[]) {
  if (hasHostFlag(args)) return hostCommand("rollback", args);
  const stray = hostOnlyFlag("rollback", args);
  if (stray !== undefined)
    usageError(`${stray} belongs to --host, which rolls back on your own server`, usageOf("rollback"));
  const id = args[0];
  if (!id) usageError("rollback: missing <version-id>", "rollback <version-id> [project-dir]");
  return failWith(cloudNoVersions("rollback"));
}

async function tailLog(parsed: TailArgs, file: string) {
  // Ctrl-C (or a terminated pipe reader) ends the stream and exits 0.
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  process.stdout.on("error", () => controller.abort());
  const sink = {
    format: parsed.format,
    filter: new LogFilter({ status: parsed.status, method: parsed.method, search: parsed.search }),
    signal: controller.signal,
    stdout: (text: string) => void process.stdout.write(text),
    stderr: (text: string) => void process.stderr.write(text),
  };
  try {
    if (file === "-") await readLogStream(Bun.stdin.stream(), sink);
    else await followLog({ ...sink, path: resolve(file), lines: parsed.lines, follow: parsed.follow });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

async function tail(args: string[]) {
  const result = parseTailArgs(args);
  if ("error" in result) usageError(result.error, TAIL_USAGE);
  const parsed = result.args;
  if (parsed.file !== undefined) return tailLog(parsed, parsed.file);
  const { apiUrl: targetUrl } = await resolveApiUrl();
  await requireCloud(targetUrl);
  return guard(() => cloudTail(parsed, targetUrl));
}

/**
 * `tail` on a Cloud endpoint. Live: the stream from GET /v1/apps/<app>/tail, with the same flags and output as `wrangler tail`; it reconnects when the server ends a
 * session (10 minutes) and Ctrl-C ends it with exit 0. `--recent` (and its old name `--sprout`): the last lines the app's host holds, oldest first, each with its time where the host records one (no levels).
 */
async function cloudTail(parsed: TailArgs, targetUrl: string) {
  const project = parsed.name === undefined ? await readProjectConfig(parsed.dir) : undefined;
  const app = parsed.name ?? project!.config.name;
  const credentials = await cloudCredentials(targetUrl, parsed.account ?? project?.account);
  if (parsed.recent || parsed.sprout) {
    const recent = await recentCloudLogs(credentials, app, parsed.linesSet ? parsed.lines : DEFAULT_RECENT_LINES);
    if (parsed.format === "json") console.log(JSON.stringify(recent));
    else if (recent.lines.length) console.log(withTimes(recent.lines, recent.times).join("\n"));
    else writeErr(dim("nothing: the host holds no output for this app"));
    return;
  }
  // Ctrl-C (or a terminated pipe reader) ends the stream and exits 0.
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  process.stdout.on("error", () => controller.abort());
  const request = cloudTailRequest(credentials, app, tailQuery(parsed));
  try {
    await runTail({
      ...request,
      format: parsed.format,
      signal: controller.signal,
      // The live tail is a GET stream: an address walk before the stream starts is safe, and none happens after it does.
      fetchFn: Object.assign(
        async (input: string | URL | Request, init?: BunFetchRequestInit) => {
          try {
            return await fetchMulti(input instanceof Request ? input.url : String(input), init);
          } catch (error) {
            // A redirect is final: the reconnect loop would otherwise retry it for ever.
            if (error instanceof RedirectRefusedError) throw new TailError(error.message);
            throw error;
          }
        },
        { preconnect: fetch.preconnect },
      ),
      // A Cloud API restart (an install) answers 5xx for ~15 s: keep reconnecting (backoff up to 8 s) until it is back or Ctrl-C.
      maxFailures: Number.POSITIVE_INFINITY,
      explain: (status, body) => explainTailRefusal(app, status, body),
    });
  } catch (error) {
    if (error instanceof TailError) fail(error.message);
    throw error;
  }
}

async function domains(args: string[]) {
  const sub =
    args[0] && !args[0].startsWith("-") && ["list", "add", "verify", "delete"].includes(args[0])
      ? args.shift()!
      : "list";
  const flags = takeFlags(args, ["--account"] as const, usageOf("domains"));
  const host = sub === "list" ? undefined : args.shift();
  if (sub !== "list" && !host)
    usageError(`domains ${sub}: missing <hostname>`, `domains ${sub} <hostname> [project-dir]`);
  const { apiUrl: targetUrl } = await resolveApiUrl();
  await requireCloud(targetUrl);
  await guard(async () => {
    // A claim belongs to the team, not to a project: --account is enough. Otherwise the project's own config names the team.
    if (host !== undefined) {
      const account = flags["--account"] ?? (await readProjectConfig(args[0])).account;
      const credentials = await cloudCredentials(targetUrl, account);
      const lines =
        sub === "add"
          ? await addCloudDomain(credentials, host)
          : sub === "verify"
            ? await verifyCloudDomain(credentials, host)
            : await deleteCloudDomain(credentials, host);
      for (const line of lines) console.log(line);
      return;
    }
    const project = await readProjectConfig(args[0]);
    const credentials = await cloudCredentials(targetUrl, flags["--account"] ?? project.account);
    for (const line of describeCloudRoutes(
      project.config.name,
      await listCloudRoutes(credentials, project.config.name),
    ))
      console.log(line);
    for (const line of describeClaims(await listCloudClaims(credentials))) console.log(line);
  });
}

async function secrets(args: string[]) {
  const sub = args[0] && ["list", "put", "delete", "bulk"].includes(args[0]) ? args.shift()! : "list";
  const noDeploy = args.includes("--no-deploy");
  if (noDeploy) args.splice(args.indexOf("--no-deploy"), 1);
  const grammar = `secrets ${sub} ${sub === "list" ? "" : sub === "bulk" ? "[file.json | file.env] " : "<NAME> "}[project-dir] [--api-url <url>] [--account <team>]`;
  const flags = takeFlags(args, ["--account"] as const, grammar);

  // `--value` is opt-in; without it the value comes from stdin, so a secret does not land in shell history. It also
  // disambiguates `secrets put NAME <value> [project-dir]`, which could not tell a value from a path.
  let inlineValue: string | undefined;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--value" || arg.startsWith("--value=")) {
      if (sub !== "put") usageError(`secrets ${sub} does not take --value`, grammar);
      inlineValue = arg === "--value" ? args[(index += 1)] : arg.slice("--value=".length);
      if (inlineValue === undefined) usageError("--value needs a value", grammar);
    } else if (arg.startsWith("-") && arg !== "-") usageError(`unknown option ${arg.split("=")[0]}`, grammar);
    else positional.push(arg);
  }

  if (sub === "bulk") return bulkSecrets(positional, flags, noDeploy);
  const name = sub === "list" ? undefined : positional.shift();
  if (sub !== "list" && !name) usageError(`secrets ${sub}: missing <NAME>`, `secrets ${sub} <NAME> [project-dir]`);
  if (name && !isBindingName(name))
    failWith({ what: "secret name must be a JavaScript identifier (letters, digits, _)" });
  const { apiUrl: targetUrl } = await resolveApiUrl();
  await requireCloud(targetUrl);
  await guard(() => cloudSecrets(sub, name, inlineValue, positional[0], targetUrl, flags["--account"], noDeploy));
}

/**
 * `secrets bulk [file]`: the input of `wrangler secret bulk` (JSON with null to delete, or .env; stdin when no file).
 * It is one PATCH and so one new version.
 */
async function bulkSecrets(positional: string[], flags: ReturnType<typeof takeFlags<"--account">>, noDeploy: boolean) {
  const file = positional.shift();
  const directory = positional[0];
  if (file === undefined && process.stdin.isTTY)
    usageError(
      "secrets bulk: missing <file>, and nothing is piped on stdin",
      "secrets bulk [file.json | file.env] [project-dir]",
    );
  let text: string;
  try {
    text = file === undefined ? await Bun.stdin.text() : await readFile(resolve(file), "utf8");
  } catch {
    return failWith({
      what: `${file}: cannot read the file`,
      next: "sproutboat secrets bulk <file.json | file.env>",
    });
  }
  let plan: BulkPlan | undefined;
  guardSync(() => {
    plan = parseBulkSecrets(text, file ?? "stdin");
  });
  const bulk = plan!;
  for (const warning of bulk.warnings) writeErr(amber(`! ${warning}`));
  const sets = Object.keys(bulk.set).length;
  const summary = `${sets} set, ${bulk.delete.length} deleted`;
  const { apiUrl: targetUrl } = await resolveApiUrl();
  const project = await readProjectConfig(directory);
  const app = project.config.name;
  await requireCloud(targetUrl);
  await guard(async () => {
    const credentials = await cloudCredentials(targetUrl, flags["--account"] ?? project.account);
    const { generation, warnings } = await patchCloudSecrets(credentials, app, bulk);
    for (const warning of shortSecretWarnings(bulk.set)) writeErr(amber(`! ${warning}`));
    for (const line of secretWarningLines(warnings)) writeErr(amber(`! ${line}`));
    await finishCloudSecretChange({ credentials, app, generation, noDeploy, what: `${summary} on ${app}` });
  });
}

/**
 * After a secrets write on the Cloud, which a host applies as a new version of the running module: wait for that, as
 * `wrangler secret put` deploys at once, unless --no-deploy asks to return once the write is stored.
 */
async function finishCloudSecretChange(input: {
  credentials: Awaited<ReturnType<typeof cloudCredentials>>;
  app: string;
  generation: number | undefined;
  noDeploy: boolean;
  what: string;
}) {
  const { credentials, app, generation, noDeploy, what } = input;
  if (generation === undefined || noDeploy) {
    console.log(ok(`${what}; applies when a host picks up the new record`));
    return;
  }
  const io = terminalIo();
  const applied = await waitForApply(makeCall(credentials), { project: app }, generation, io);
  if (applied) console.log(ok(`${what}; a new version is live (generation ${generation})`));
  else
    console.log(
      amber(`! ${what}; generation ${generation} is saved, but no host has applied it yet: it goes live when one does`),
    );
}

async function cloudCredentials(apiUrl: string, account: string | undefined) {
  const io = terminalIo();
  const session = await resolveSession({
    apiUrl,
    io,
    account,
    env: environment().cli,
    login: (hint) =>
      loginAndStore({ apiUrl, io, hostname: osHostname(), os: `${osPlatform()} ${osArch()}`, account: hint }),
  });
  return {
    apiUrl,
    token: session.token,
    tokenFromEnv: session.source !== "stored login",
    team: session.slug,
    tokenSource: session.source,
  };
}

async function cloudSecrets(
  sub: string,
  name: string | undefined,
  inlineValue: string | undefined,
  directory: string | undefined,
  apiUrl: string,
  accountFlag: string | undefined,
  noDeploy: boolean,
) {
  const project = await readProjectConfig(directory);
  const app = project.config.name;
  const credentials = await cloudCredentials(apiUrl, accountFlag ?? project.account);
  if (sub === "list") {
    const names = await listCloudSecrets(credentials, app);
    console.log(names.length ? names.join("\n") : "no secrets");
    return;
  }
  if (sub === "delete") {
    const generation = await deleteCloudSecret(credentials, app, name!);
    await finishCloudSecretChange({ credentials, app, generation, noDeploy, what: `removed ${name} from ${app}` });
    return;
  }
  const value = inlineValue ?? (await Bun.stdin.text()).replace(/\r?\n$/, "");
  if (!value)
    failWith({
      what: "no value for the secret",
      why: "pipe it on stdin, or pass --value <value>",
      next: `sproutboat secrets put ${name}`,
    });
  const { generation, warnings } = await putCloudSecret(credentials, app, name!, value);
  for (const warning of shortSecretWarnings({ [name!]: value })) writeErr(amber(`! ${warning}`));
  for (const line of secretWarningLines(warnings)) writeErr(amber(`! ${line}`));
  await finishCloudSecretChange({ credentials, app, generation, noDeploy, what: `set ${name} on ${app}` });
}

async function confirmOnTerminal(question: string): Promise<boolean> {
  await banner?.beforePrompt();
  return promptConfirm(question, true, {
    ways: "pass --yes to skip the question",
    unavailable: { what: "confirming needs a terminal", next: "re-run with --yes" },
  });
}

/** `d1 execute` names a database it cannot find as Wrangler does; the migrations commands keep their own sentence. */
function pickD1(
  config: SproutboatConfig,
  database: string,
  names: Record<string, string>,
  sub: string,
  configFile: string,
) {
  try {
    return pickBinding(config, database, names);
  } catch (error) {
    if (sub === "execute" && error instanceof CloudError)
      throw new CloudError(`Couldn't find a D1 DB with the name or binding '${database}' in your ${configFile} file.`);
    throw error;
  }
}

async function d1Contents(args: string[]) {
  const area = args.shift()!;
  let sub: "execute" | "export" | "create" | "list" | "apply" = area === "export" ? "export" : "execute";
  if (area === "migrations") {
    const word = args.shift();
    if (word !== "create" && word !== "list" && word !== "apply")
      usageError(
        word ? `d1 migrations: unknown subcommand "${word}"` : "d1 migrations: missing subcommand",
        "d1 migrations <create | list | apply> <database> ...",
      );
    sub = word;
  }
  const usage = {
    execute: EXECUTE_USAGE,
    export: EXPORT_USAGE,
    create: CREATE_USAGE,
    list: LIST_USAGE,
    apply: APPLY_USAGE,
  }[sub];
  let parsed: ReturnType<typeof parseD1Flags>;
  try {
    parsed = parseD1Flags(args, usage, sub === "execute");
  } catch (error) {
    if (error instanceof D1UsageError) return usageError(error.message, error.usage, sub === "execute" ? 1 : 2);
    throw error;
  }
  const { positional, flags } = parsed;
  const [database, message] = positional;
  // Wrangler exits 1 for a bad argument of `d1 execute`; the migrations commands keep this CLI's 2.
  if (!database && sub === "execute") usageError("Not enough non-option arguments: got 0, need at least 1", usage, 1);
  if (sub === "export") {
    if (!database) usageError("d1 export: missing <database>", usage);
    if (flags.remote) usageError("d1 export only supports local databases", usage);
    if (!flags.output) usageError("d1 export needs --output <file>", usage);
    if (flags.noSchema && flags.noData) usageError("choose either --no-schema or --no-data", usage);
  }
  if (!database) usageError(`d1 migrations ${sub}: missing <database>`, usage);
  if (sub === "create" && (!message || positional.length > 2))
    usageError("d1 migrations create: missing <name>", usage);
  if (sub !== "create" && positional.length > 1)
    usageError(
      sub === "execute" ? `Unknown argument: ${positional[1]}` : `unexpected argument "${positional[1]}"`,
      usage,
      sub === "execute" ? 1 : 2,
    );
  if (sub === "create" && (flags.local || flags.remote))
    usageError("d1 migrations create works on files only; drop --local and --remote", usage);
  if ((flags.host !== undefined || flags.sproutdState !== undefined) && sub !== "list" && sub !== "apply")
    usageError(
      `d1 ${sub === "execute" ? sub : `migrations ${sub}`} does not take --host or --sproutd-state: d1 migrations list and apply do`,
      usage,
    );
  if (flags.host !== undefined) {
    const globals = globalFlags();
    const clash = [
      globals.apiUrl !== undefined ? "--api-url" : undefined,
      globals.profile !== undefined ? "--profile" : undefined,
      globals.env !== undefined ? "--env" : undefined,
    ].filter((name): name is string => name !== undefined);
    if (clash.length > 0)
      usageError(
        `--host works on your own server, so it cannot be combined with ${clash.join(", ")}: a control plane, a profile or an environment has no meaning there`,
        usage,
      );
  }

  // Wrangler's location line comes first, and --json leaves it out.
  if (sub === "execute" && !flags.json) process.stdout.write(resourceLocation(flags.remote && !flags.local));
  const project = await readProjectConfig();
  const io: D1Io = {
    log: (line) => console.log(line),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && !(sub === "apply" && flags.yes),
    tty: Boolean(process.stdout.isTTY),
    confirm: confirmOnTerminal,
  };
  if ((sub === "execute" || sub === "export") && flags.json) {
    // As in Wrangler an error under --json is JSON on stdout (after a blank line), and stderr stays empty.
    try {
      await d1Run();
    } catch (error) {
      if (!(error instanceof CloudError)) throw error;
      console.log(`\n${JSON.stringify({ error: { text: error.message } }, null, 2)}`);
      process.exitCode = 1;
    }
    return;
  }
  try {
    await guard(() => d1Run());
  } catch (error) {
    if (error instanceof D1UsageError) usageError(error.message, error.usage);
    throw error;
  }

  async function d1Run() {
    const binding = pickD1(project.config, database!, project.d1Names, sub, project.configFile);
    if (sub === "export") {
      const path = localDatabasePath(project.directory, binding, flags.persistTo);
      const result = await exportD1(path, flags.output!, flags);
      io.log(flags.json ? JSON.stringify(result) : `Exported ${binding.binding} to ${result.output}`);
      return;
    }
    const rawDir = project.migrationsDirs[binding.binding] ?? project.migrationsDir;
    const dir = resolve(project.directory, rawDir ?? DEFAULT_MIGRATIONS_DIR);
    const glob = migrationsGlob(
      project.migrationsDirs[binding.binding],
      project.migrationsPatterns[binding.binding],
      project.configFile,
    );
    const options: MigrationsOptions = { glob, table: project.migrationsTables[binding.binding] };
    if (sub === "create") {
      await createMigration(dir, message!, io, new Date(), glob);
      return;
    }
    if (sub === "list" || sub === "apply") requireMigrationsFolder(dir, rawDir !== undefined, project.configFile);
    if (flags.host !== undefined && (sub === "list" || sub === "apply")) {
      const code = await migrateOverSsh(
        {
          command: sub,
          host: flags.host,
          name: project.config.name,
          binding: binding.binding,
          dir,
          dirConfigured: rawDir !== undefined,
          configFile: project.configFile,
          options,
          verbosity: flags.verbose ? "verbose" : flags.quiet ? "quiet" : "normal",
          interactive: io.interactive,
          confirm: confirmOnTerminal,
        },
        { verbosity: flags.verbose ? "verbose" : flags.quiet ? "quiet" : "normal", color: colorEnabled },
        { out: (line) => console.log(line), err: (line) => writeErr(line) },
      );
      if (code !== 0) process.exitCode = code;
      return;
    }
    if (sub === "execute" && flags.local && flags.remote && (flags.command || flags.file !== undefined))
      throw new CloudError("Error: can't use --local and --remote at the same time");
    let runner: Runner;
    if (flags.remote) {
      const { apiUrl: targetUrl } = await resolveApiUrl();
      const app = project.config.name;
      await requireCloud(targetUrl);
      const credentials = await cloudCredentials(targetUrl, flags.account ?? project.account);
      const call = makeCall(credentials);
      runner = remoteRunner({
        label: `${app} database ${binding.binding}`,
        project: app,
        binding: binding.binding,
        send: async (body) => {
          const reply = await call({
            method: "POST",
            path: `/v1/apps/${app}/d1/${binding.binding}/query`,
            json: body,
            ok: DATA_ERROR_STATUSES,
          });
          return { status: reply.status, body: reply.body, headers: reply.headers };
        },
      });
    } else if (flags.sproutdState !== undefined) {
      runner = sproutdStateRunner(resolve(flags.sproutdState), project.config.name, binding.binding);
    } else {
      runner = localRunner(localDatabasePath(project.directory, binding, flags.persistTo));
    }
    if (sub === "execute") {
      const id = binding.resourceId ?? binding.binding;
      const directory = relative(
        process.cwd(),
        dirname(localDatabasePath(project.directory, binding, flags.persistTo)),
      );
      await executeSql({
        flags,
        runner,
        target: { name: database!, id, directory },
        remote: flags.remote,
        io,
        cwd: process.cwd(),
      });
    } else if (sub === "list") await listMigrations(runner, dir, io, options);
    else await applyMigrations(runner, dir, io, options);
  }
}

/** `r2 object get | put | delete <bucket>/<key>`: local dev storage unless `--remote`; on the Cloud the bucket is a binding of the project. */
async function r2Object(args: string[]) {
  args.shift();
  const sub = args.shift();
  if (sub !== "get" && sub !== "put" && sub !== "delete")
    usageError(
      sub ? `r2 object: unknown subcommand "${sub}"` : "r2 object: missing subcommand",
      "r2 object <get | put | delete> <bucket>/<key> [--local | --remote]",
    );
  const usage = sub === "get" ? R2_GET_USAGE : sub === "put" ? R2_PUT_USAGE : R2_DELETE_USAGE;
  try {
    const { positional, flags } = parseObjectArgs(args, usage);
    if (positional.length > 1) usageError(`Unknown argument: ${positional[1]}`, usage, 1);
    if (positional.length === 0) usageError("Not enough non-option arguments: got 0, need at least 1", usage, 1);
    if (sub === "put" && flags.file === undefined && !flags.pipe)
      usageError("Either the --file or --pipe options are required.", usage, 1);
    // Wrangler's location line comes before the object path is checked, and is left out when the bytes go through a pipe.
    if (!(flags.pipe && sub !== "delete")) process.stdout.write(resourceLocation(flags.remote === true));
    const { bucket, key } = parseObjectPath(positional[0], usage);
    const project = await readProjectConfig();
    const app = project.config.name;
    const bindings = (project.config.r2_buckets ?? []).map((entry) => (isString(entry) ? entry : entry.binding));
    const unbound = () =>
      fail(
        bindings.length === 0
          ? `sproutboat.jsonc has no r2_buckets, so there is no bucket "${bucket}" (add "r2_buckets": ["${bucket}"])`
          : `no R2 binding "${bucket}" in sproutboat.jsonc (it has: ${bindings.join(", ")})`,
      );
    const io = {
      log: (line: string) => console.log(line),
      stdout: { write: (bytes: Uint8Array) => void process.stdout.write(bytes) },
    };
    const run = (target: ObjectTarget) =>
      guard(async () => {
        if (sub === "get") await getObject(target, key, flags, io, process.cwd());
        else if (sub === "delete") await deleteObject(target, key, io);
        else
          await putObject(target, key, flags, io, process.cwd(), () =>
            readCapped(
              Bun.stdin.stream(),
              OBJECT_MAX_BYTES,
              () =>
                new CloudError(
                  `the piped object is larger than ${OBJECT_MAX_BYTES / 1024 / 1024} MiB, the most an object can be`,
                ),
            ),
          );
      });
    if (!flags.remote) {
      // Like Wrangler 4: the local files `sproutboat dev` uses, with no credentials and no network.
      if (!bindings.includes(bucket)) unbound();
      const store = openLocalStore({
        projectDir: project.directory,
        config: project.config,
        persistTo: flags.persistTo,
      });
      try {
        await run(localObjectTarget(store, app, bucket));
      } finally {
        store.close();
      }
      return;
    }
    const { apiUrl: targetUrl } = await resolveApiUrl();
    await requireCloud(targetUrl);
    if (!bindings.includes(bucket)) unbound();
    const credentials = await guard(() => cloudCredentials(targetUrl, flags.account ?? project.account));
    await run(cloudTarget(credentials.apiUrl, credentials.token, app, bucket));
  } catch (error) {
    if (error instanceof R2UsageError) usageError(error.message, error.usage, error.exitCode);
    throw error;
  }
}

/**
 * `kv`, `d1`, `r2` and `queues`: Wrangler's spellings and the older ones are told apart in storage-cli.ts. The resource
 * verbs and the KV key commands have no Cloud API yet; on a Cloud they answer with a sentence (exit 1) before any
 * credential is read or any `/api/*` route is called.
 */
async function storageRoute(product: StorageName, args: string[]) {
  let route: ReturnType<typeof routeStorage>;
  try {
    route = routeStorage(product, args);
  } catch (error) {
    if (error instanceof StorageUsageError) return usageError(error.message, error.usage, error.exitCode);
    throw error;
  }
  if (route.kind === "passthrough") return route.handler === "d1-contents" ? d1Contents(args) : r2Object(args);
  if (route.kind === "kv-contents" && !route.remote) return kvContentsLocal(route);
  // Every other route needs a Cloud API that does not exist yet: say so, and what works instead.
  const unavailable = cloudUnavailable(route);
  if (unavailable !== undefined) failWith(unavailable);
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** The first argument that is neither a flag nor a flag's value, removed from `args`. */
function takePositional(args: string[]): string | undefined {
  const at = positionalIndexes(args)[0];
  return at === undefined ? undefined : args.splice(at, 1)[0];
}

/**
 * `kv key | bulk` without `--remote`: local dev storage, the files `sproutboat dev` keeps (local-storage.ts). No credentials
 * are read and no endpoint is called. The namespace has to be a `kv_namespaces` binding of the project in the current
 * directory. Output is Wrangler 4.170.0's (wrangler-output.ts).
 */
async function kvContentsLocal(route: KvContents): Promise<void> {
  const args = [...route.args];
  const verb = args.shift();
  const project = await readProjectConfig();
  const io: KvIo = {
    write: (bytes) => void process.stdout.write(bytes),
    log: (line) => console.log(line),
    warn: (line) => writeErr(line),
    readFile: (path) => readFile(resolve(path)),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: confirmOnTerminal,
  };
  await guard(async () => {
    const ns = localKvBinding(project.config, route.selector);
    const store = openLocalStore({ projectDir: project.directory, config: project.config, persistTo: route.persistTo });
    try {
      if (route.area === "key") {
        if (verb === "delete" || verb === "put" || verb === "get" || verb === "list")
          await localKvKey(store, ns, verb, args, io, { option, takePositional });
      } else {
        const input = takePositional(args);
        if (!input || (verb !== "get" && verb !== "put" && verb !== "delete"))
          usageError(
            "Not enough non-option arguments: got 0, need at least 1",
            "kv bulk <get | put | delete> <file> --binding <BINDING>",
            1,
          );
        await localKvBulk(store, ns, verb, input, args, io);
      }
    } finally {
      store.close();
    }
  });
}

/** A yes/no that defaults to no (Wrangler's delete asks the same way); anything but y or yes is a no. */
async function confirmDefaultNo(question: string): Promise<boolean> {
  await banner?.beforePrompt();
  return promptConfirm(question, false, {
    ways: "pass --force to delete without asking",
    unavailable: { what: "deleting needs a terminal", next: "re-run with --force" },
  });
}

const DELETE_USAGE = "delete [project-dir] [--name <project>] [--account <team>] [--force | --yes | -y]";

async function deleteProject(args: string[]) {
  // `sproutboat delete [project-dir] [--name <project>] [--force]`, flags in any order. --force, -f, --yes and -y all skip the question.
  const positional: string[] = [];
  let confirmed = false;
  let explicitName: string | undefined;
  let account: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--yes" || arg === "-y" || arg === "--force" || arg === "-f") confirmed = true;
    else if (arg === "--name") explicitName = args[(index += 1)] ?? "";
    else if (arg === "--account") account = args[(index += 1)] ?? "";
    else if (arg.startsWith("--name=")) explicitName = arg.slice("--name=".length);
    else if (arg.startsWith("--account=")) account = arg.slice("--account=".length);
    else if (!arg.startsWith("-")) positional.push(arg);
    else usageError(`delete: unknown flag "${arg}"`, DELETE_USAGE);
  }
  if (explicitName !== undefined && (explicitName === "" || explicitName.startsWith("-")))
    usageError("delete: --name needs a project name", DELETE_USAGE);
  if (account !== undefined && (account === "" || account.startsWith("-")))
    usageError("delete: --account needs a team name", DELETE_USAGE);

  const { apiUrl: targetUrl } = await resolveApiUrl();
  await requireCloud(targetUrl);
  const project = explicitName === undefined ? await readProjectConfig(positional[0]) : undefined;
  const app = explicitName ?? project!.config.name;
  if (!confirmed) {
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!interactive) {
      const command = `sproutboat delete${positional[0] ? ` ${positional[0]}` : explicitName ? ` --name ${explicitName}` : ""} --force`;
      failWith(deleteNeedsConfirmation(app, command));
    }
    if (
      !(await confirmDefaultNo(
        `Delete "${app}"? This permanently removes the app and its routes and cannot be undone.`,
      ))
    ) {
      console.log("not deleted");
      return;
    }
  }
  await guard(async () => {
    const credentials = await cloudCredentials(targetUrl, account ?? project?.account);
    if (await deleteCloudApp(credentials, app))
      console.log(ok(`deleted ${app}; it stops serving within a few seconds, and its slot is free again`));
    else
      fail(`${app} is not deployed on this team (nothing to delete); check the name with: sproutboat deployments list`);
  });
}

async function help(): Promise<never> {
  const plan = bannerPlan("help", [], terminalSurface()) === "none" ? "none" : "line";
  await terminalBanner(plan, "stdout").open();
  console.log(helpText());
  process.exit(0);
}

function usage(): never {
  writeErr(`${rose("✗")} unknown command "${command}"\n  ${dim("run `sproutboat` for the list of commands")}`);
  process.exit(2);
}

async function toolchain(args: string[]): Promise<void> {
  if (args[0] !== "doctor" || args.slice(1).some((arg) => arg !== "--json"))
    usageError("expected toolchain doctor", "toolchain doctor [--json]");
  const report = inspectToolchain();
  if (args.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`host: ${report.host}`);
  console.log(`cache: ${report.cacheRoot}`);
  console.log(`Porffor: ${report.porffor.version} (${report.porffor.present ? "ready" : "acquired on first build"})`);
  console.log(`  ${report.porffor.path}${report.porffor.override ? " (override)" : ""}`);
  console.log(`Zig: ${report.zig.version} (${report.zig.platform ?? "unsupported host"})`);
  console.log(`  ${report.zig.path ?? "set SPROUTBOAT_ZIG to a supported Zig binary"}`);
  console.log(
    `  ${report.zig.present ? "ready" : "acquired on first deployment build"}${report.zig.override ? " (override)" : ""}`,
  );
  console.log(
    `SQLite: ${report.sqlite.version} (${report.sqlite.present ? "cached" : "acquired for standalone builds"})`,
  );
  console.log(`  ${report.sqlite.path}`);
  console.log(
    `BearSSL: ${report.bearssl.version} (${report.bearssl.present ? "cached" : "acquired for standalone builds"})`,
  );
  console.log(`  ${report.bearssl.path}`);
  console.log(
    `host compiler: ${report.prerequisites.cc ?? "missing: install Xcode Command Line Tools or a C compiler"}`,
  );
  console.log(`archiver: ${report.prerequisites.ar ?? "missing: install an archiver"}`);
  console.log(`archive extractor: ${report.prerequisites.tar ?? "missing: install tar with xz support"}`);
  if (process.platform === "darwin")
    console.log(`macOS SDK tools: ${report.prerequisites.xcrun ?? "missing: run xcode-select --install"}`);
  if (process.platform === "darwin")
    console.log(`macOS SDK: ${report.prerequisites.sdk ?? "missing: run xcode-select --install"}`);
}

function usageOf(name: string): string {
  const found = COMMANDS.find((c) => c.name === name);
  return found?.args ? `${name} ${found.args}` : name;
}

function commandHelp(name: string): never {
  const found = COMMANDS.find((c) => c.name === resolveCommand(name));
  if (!found) usage();
  console.log(`${dim(`usage: ${CLI_NAME} ${name}${found.args ? ` ${found.args}` : ""}`)}\n\n${found.summary}`);
  process.exit(0);
}

const BASH_COMPLETION = (names: string) =>
  `_sproutboat_complete() {\n  local cur=\${COMP_WORDS[COMP_CWORD]}\n  if [ "$COMP_CWORD" -eq 1 ]; then\n    COMPREPLY=($(compgen -W "${names}" -- "$cur"))\n  fi\n}\ncomplete -F _sproutboat_complete ${CLI_NAME}\n`;
const ZSH_COMPLETION = (names: string) => `#compdef ${CLI_NAME}\n_arguments '1: :(${names})'\n`;
const FISH_COMPLETION = (names: string) => `complete -c ${CLI_NAME} -n "__fish_use_subcommand" -a "${names}"\n`;

function complete(shell?: string): void {
  const names = COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]).join(" ");
  const scripts = { bash: BASH_COMPLETION(names), zsh: ZSH_COMPLETION(names), fish: FISH_COMPLETION(names) };
  const key = shell ?? process.env.SHELL?.split("/").pop() ?? "bash";
  const script = key === "bash" || key === "zsh" || key === "fish" ? scripts[key] : undefined;
  if (!script) usageError(`complete: unsupported shell "${key}"`, "complete [bash | zsh | fish]");
  console.log(script);
}

/** Commands that never read a project config: --env has nothing to select there. */
const ENV_FREE_COMMANDS = new Set(["init", "toolchain", "login", "logout", "whoami", "profile", "complete"]);

const GLOBAL_USAGE = [
  "<command> [-c, --config <file>] [--cwd <dir>] [-e, --env <name>]",
  "[--env-file <file>]... [--profile <name>] [--api-url <url>] [-v, --version]",
];
let banner: Banner | undefined;

function terminalSurface() {
  return { stdoutIsTty: Boolean(process.stdout.isTTY), stderrIsTty: Boolean(process.stderr.isTTY), env: process.env };
}

/** The version line goes to stderr, where a command's own warnings go, so it never reaches a pipe; the top-level help is stdout. */
function terminalBanner(plan: BannerPlan, stream: "stdout" | "stderr"): Banner {
  const target = stream === "stdout" ? process.stdout : process.stderr;
  return createBanner({
    version: CLI_VERSION,
    plan,
    style: { color: colorWanted(Boolean(target.isTTY), process.env) },
    hint: updateHint(process.execPath),
    write: (line) => void target.write(`${line}\n`),
    latest: () => outdatedVersion(CLI_VERSION),
    notifiedAt: noticeShownAt,
    markNotified: markNoticeShown,
    now: Date.now,
  });
}

/** A global flag with no value: the usage of the command it came with, when that lists the flag, as for its own flags. */
function globalFlagUsage(argv: readonly string[], flag: string): string | readonly string[] {
  const name = argv.find((arg) => !arg.startsWith("-"));
  const usage = name === undefined ? undefined : usageOf(resolveCommand(name));
  return usage !== undefined && new RegExp(`(^|[\\s[|])${flag}[\\s\\]]`).test(usage) ? usage : GLOBAL_USAGE;
}

const parsedArgv = extractGlobalFlags(process.argv.slice(2));
if ("error" in parsedArgv) usageError(parsedArgv.error, globalFlagUsage(process.argv.slice(2), parsedArgv.flag));
const globals = parsedArgv.flags;
if (globals.version) {
  // Like cf: the bare version on stdout, the banner line on stderr only on a terminal.
  const quiet = process.argv.slice(2).some((arg) => arg === "-q" || arg === "--quiet");
  if (process.stderr.isTTY && !process.env.CI && !quiet) {
    const style = { color: colorWanted(true, process.env) };
    const lines = bannerLines(CLI_VERSION, await outdatedVersion(CLI_VERSION), updateHint(process.execPath), style);
    for (const line of lines) process.stderr.write(`${line}\n`);
  }
  console.log(CLI_VERSION);
  process.exit(0);
}
if (globals.cwd !== undefined) {
  try {
    process.chdir(globals.cwd);
  } catch {
    fail(`--cwd: no such directory: ${globals.cwd}`);
  }
}
setGlobalFlags(globals);
let logVerbosity: Verbosity = "normal";
setDefaultLog((event) => {
  if (event.kind === "info" && event.toolchainDownload) {
    if (logVerbosity === "quiet") return;
    console.log(toolchainDownloadLine({ verbosity: logVerbosity, color: colorEnabled }));
    if (logVerbosity === "verbose") console.log(dim(`  ${event.message}`));
    return;
  }
  if (event.kind === "warn" && event.message.startsWith(WAITING_FOR_BUILD)) {
    const line = buildWaitLine(event.message.slice(WAITING_FOR_BUILD.length), {
      verbosity: logVerbosity,
      color: colorEnabled,
    });
    // On a terminal the compile ticker may stand on this line.
    if (logVerbosity !== "quiet") writeErr(`${colorEnabled && process.stderr.isTTY ? "\r\x1b[2K" : ""}${line}`);
    return;
  }
  consoleLog(event);
});

/** `-q`/`--quiet` and `--verbose` for the local commands, as deploy --host: one adds detail, the other removes it. */
function takeOutputFlags(command: string, args: string[], usage: string) {
  const parsed = parseOutputFlags(args);
  if (parsed.conflict)
    usageError(`${command}: --verbose and -q cannot be used together: one adds detail, the other removes it`, usage);
  return { verbosity: parsed.verbosity, args: parsed.args };
}

/** The build's output for `build --target sproutd` when it runs directly, not through deploy --host's sink. */
function buildSink(verbosity: Verbosity): BuildSink {
  const io = commandOutput(verbosity);
  let said = false;
  return {
    io,
    runIt: true,
    downloading: () => {
      if (said) return;
      said = true;
      io.step("wait", "first build", "downloading the toolchain");
    },
  };
}
const [command, ...args] = parsedArgv.rest;
if (command === undefined || command === "help" || command === "-h" || command === "--help") await help();
if (args.includes("-h") || args.includes("--help")) commandHelp(command);

// A flag a command cannot honour is an error, not a quiet no-op: `deploy --env staging` must not deploy.
if (globals.env !== undefined && ENV_FREE_COMMANDS.has(command))
  usageError(`${command} does not use --env: it has no project config to select an environment in`, GLOBAL_USAGE);
if (globals.envFiles.length > 0 && command !== "dev" && command !== "run")
  usageError(`${command} does not read env files; --env-file is for \`dev\` and \`run\``, GLOBAL_USAGE);
if (globals.profile !== undefined && !PROFILE_NAME.test(globals.profile))
  usageError(`"${globals.profile}" is not a profile name (letters, digits, . _ -; at most 64)`, GLOBAL_USAGE);
if (globals.apiUrl !== undefined) {
  if (!ENDPOINT_COMMANDS.has(command))
    usageError(
      `${command} does not talk to a control plane, so --api-url means nothing here; to choose where the other commands go use --profile <name> or SPROUTBOAT_API_URL`,
      GLOBAL_USAGE,
    );
  if (!/^https?:\/\/[^\s/]+/i.test(globals.apiUrl))
    usageError(
      `--api-url "${globals.apiUrl}" is not an http(s) URL, such as https://dash.sproutboat.com`,
      GLOBAL_USAGE,
    );
}
// What each command accepts: an unknown flag is an error, `--flag=value` becomes `--flag value`, and a URL is never
// read as a project directory (options.ts).
const checked = checkOptions(command, args);
if ("error" in checked) {
  // Wrangler's own words and exit code for the commands that print what it prints (wrangler-output.ts).
  const operation = ["get", "put", "delete"].includes(args[1] ?? "");
  const wrangler =
    (command === "kv" &&
      ((args[0] === "key" && (operation || args[1] === "list")) || (args[0] === "bulk" && operation))) ||
    (command === "r2" && args[0] === "object" && operation) ||
    (command === "d1" && args[0] === "execute");
  if (wrangler && checked.flag !== undefined) usageError(unknownArguments([checked.flag]), usageOf(command), 1);
  usageError(`${command}: ${checked.error}`, usageOf(command));
}
args.splice(0, args.length, ...checked.args);

banner = terminalBanner(bannerPlan(command, args, terminalSurface()), "stderr");
await banner.open();

// A login file that cannot be read stops every command the same way, with its path and the way out, not a stack trace.
try {
  switch (resolveCommand(command)) {
    case "init": {
      const parsed = takeOutputFlags("init", args, usageOf("init"));
      logVerbosity = parsed.verbosity;
      await init(parsed.args, parsed.verbosity);
      break;
    }
    case "check": {
      const parsed = takeOutputFlags("check", args, usageOf("check"));
      logVerbosity = parsed.verbosity;
      await check(parsed.args, parsed.verbosity);
      break;
    }
    case "types": {
      const parsed = takeOutputFlags("types", args, TYPES_USAGE);
      logVerbosity = parsed.verbosity;
      await types(parsed.args, parsed.verbosity);
      break;
    }
    case "dev": {
      const parsed = takeOutputFlags("dev", args, DEV_USAGE);
      logVerbosity = parsed.verbosity;
      await dev(parsed.args, parsed.verbosity);
      break;
    }
    case "run":
      await run(args);
      break;
    case "build": {
      const parsed = takeOutputFlags("build", args, usageOf("build"));
      const verbosity = parsed.verbosity;
      args.splice(0, args.length, ...parsed.args);
      logVerbosity = verbosity;
      const targetAt = args.indexOf("--target");
      const targetArg = targetAt >= 0 ? args[targetAt + 1] : undefined;
      if (targetArg === "sproutd") {
        const valued = new Set(["--target", "--out", "--sproutd", "--generation", "--kit", "--arch"]);
        const here = args.find((arg, at) => !arg.startsWith("--") && !valued.has(args[at - 1] ?? ""));
        for (const flagName of ["--standalone", "--release", "--deploy-files", "--emit-only"])
          if (args.includes(flagName))
            usageError(`${flagName} is for the standalone build, not --target sproutd`, SPROUTD_BUILD_USAGE);
        await buildSproutd(here, args, buildSink(verbosity));
        break;
      }
      if (
        args.includes("--out") ||
        args.includes("--sproutd") ||
        args.includes("--generation") ||
        args.includes("--kit") ||
        args.includes("--arch")
      )
        usageError("--out, --kit, --arch, --sproutd and --generation belong to --target sproutd", SPROUTD_BUILD_USAGE);
      const target = targetAt < 0 ? "linux-x86_64" : parseTarget(targetArg);
      if (target === undefined)
        usageError(
          `unknown --target ${targetArg === undefined ? "(missing)" : `"${targetArg}"`}`,
          `build [--target ${TARGET_NAMES}] [project-dir]`,
        );
      const directory = args.find((arg, at) => !arg.startsWith("--") && (targetAt < 0 || at !== targetAt + 1));
      const deployFiles = args.includes("--deploy-files");
      if ((deployFiles || target === "linux-arm64") && !args.includes("--standalone"))
        usageError(
          `${deployFiles ? "--deploy-files" : "--target linux-arm64"} requires --standalone: the platform runs x86_64`,
          "build --standalone [--target linux-x64 | linux-arm64] [--deploy-files] [project-dir]",
        );
      if (deployFiles && !isLinuxTarget(target))
        usageError(
          "--deploy-files needs a Linux target",
          "build --standalone --target linux-x64 --deploy-files [project-dir]",
        );
      if (args.includes("--emit-only")) await emitOnly(directory, target, args.includes("--standalone"), verbosity);
      else if (args.includes("--standalone"))
        await buildStandaloneBinary(directory, target, deployFiles, isReleaseBuild(args), verbosity);
      else await build(directory, target, verbosity);
      break;
    }
    case "toolchain":
      await toolchain(args);
      break;
    case "login":
      await login(args);
      break;
    case "logout":
      await logout(args);
      break;
    case "whoami":
      await whoami(args);
      break;
    case "profile":
      await profile(args);
      break;
    case "deploy":
      await deploy(args);
      break;
    case "deployments":
      await deployments(args);
      break;
    case "versions":
      await versions(args);
      break;
    case "rollback":
      await rollback(args);
      break;
    case "domains":
      await domains(args);
      break;
    case "secrets":
      await secrets(args);
      break;
    case "kv":
    case "d1":
    case "r2":
    case "queues":
      // SAFETY: the four case labels above are the four StorageName values.
      await storageRoute(resolveCommand(command) as StorageName, args);
      break;
    case "tail":
      await tail(args);
      break;
    case "delete":
      await deleteProject(args);
      break;
    case "complete":
      complete(args[0]);
      break;
    default:
      usage();
  }
} catch (error) {
  if (error instanceof LoginStoreError) failWith(error.failure);
  throw error;
}
exitIfKeychainWaits();
