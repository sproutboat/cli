/**
 * `sproutboat deploy` against the Sproutboat Cloud: upload the compiled module by digest, the assets by hash,
 * write the app, and wait for a host to apply it. The same calls tools/sbcloud-deploy makes in the cloud repo.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism, freemem } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { APP_NAME_MAX } from "./wrangler-config";
import { readAssetRules, walkAssets, type AssetEntry, type AssetManifest } from "./assets";
import { assetsRefusal, cloudRulesRefusal } from "./assets-guard";
import type { SproutboatConfig } from "./config";
import { MAX_BINDINGS, type CloudBindings, type RecordBinding, type RecordQueueConsumer } from "./cloud-bindings";
import type { BundleUpload } from "./bundle-deploy";
import {
  authHeaders,
  cannotReach,
  CloudError,
  EndpointRedirectError,
  explainApiFailure,
  KeyRefusedError,
  parseBody,
  type CloudIo,
  type TokenSource,
} from "./cloud";
import { refusedEnvKey, refusedKey, type Failure } from "./failure";
import {
  createCloudOutput,
  formatBuildState,
  formatBuildSummary,
  formatKiB,
  formatLogLines,
  formatMB,
  formatSeconds,
  type CloudOutput,
} from "./cloud-output";
import { isSafeInteger, isString, jsonObject, type JsonObject, type JsonValue } from "./json";
import { moduleInputDigest, recordModule, reusableModule } from "./module-cache";
import { fetchMulti, RedirectRefusedError } from "./multi-fetch";
import { CLI_VERSION } from "./report";
import { dim, ok, rose, step } from "./style";

export const CLOUD_PROJECT_RE = new RegExp(`^[a-z0-9]([a-z0-9-]{1,${APP_NAME_MAX - 2}}[a-z0-9])?$`);

/** Compiler progress lines ("parsed", "generated IR", "[12.3ms] optimized") say how far it got, not why it stopped. */
const PROGRESS =
  /^(\[[^\]]*\]\s*)?(\S+\s+)?(parsed|generated IR|optimi[sz]ed|compiled|linked|assembled|lowered|wrote)\b[^a-z]*$/i;
const REASON = /error|fail|time(d)? ?out|exceed|reject|unsupported|cannot|can't|not allowed|killed|stopped/i;

/** The line the final "build failed:" shows: a reason beats progress lines, the last reason beats the first (the compiler's
 * own message comes after its warnings), and with no reason the first line. The full text stays in the build log above. */
export function buildFailureHeadline(message: string | undefined): string {
  const lines = (message ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "no reason given";
  const real = lines.filter((l) => !PROGRESS.test(l));
  const reasons = real.filter((l) => REASON.test(l));
  return (reasons.at(-1) ?? real.at(-1) ?? lines[0])!;
}

/** What the final "build failed:" shows. `abi_rejected` is the one failure whose whole message is the answer (what differs, which shared
 * units, the likely cause, that no CLI version causes it), so it is shown in full, a sentence to a line, instead of one headline. */
export function buildFailureText(error: { code?: string; message: string } | null): string {
  if (error?.code !== "abi_rejected") return buildFailureHeadline(error?.message);
  const sentences = error.message
    .split(/\.\s+(?=[A-Za-z])/)
    .map((s) => s.trim().replace(/\.$/, ""))
    .filter((s) => s && !PROGRESS.test(s));
  return sentences.map((s, i) => (i === 0 ? s : `\n  ${s}`)).join("");
}

export {
  formatBuildState,
  formatBuildSummary,
  formatKiB,
  formatLogLines,
  formatMB,
  formatSeconds,
} from "./cloud-output";

export const hostFor = (project: string, team: string): string => `${project}.${team}.sproutboat.app`;

function reportOf(io: CloudIo): CloudOutput {
  if (io.report) return io.report;
  return createCloudOutput(
    { verbosity: "normal", color: false },
    { out: (line) => io.log(line), err: (line) => io.warn(line) },
  );
}

type AssetVariant = { hash: string; size: number };
type CloudAssetEntry = AssetEntry & { br?: AssetVariant; gz?: AssetVariant };

/** Files worth a brotli (q11) and a gzip (9) copy: text, JSON, XML, SVG, WASM. Same rule as tools/sbcloud-assets.ts in the Cloud repo. */
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|xml|wasm|manifest\+json)\b|image\/svg\+xml\b)/;
const MIN_VARIANT_SOURCE = 1024;
const MARKDOWN_TYPE = "text/markdown; charset=utf-8";

export type AssetBlob = { file: string } | { bytes: Uint8Array };
export const readAssetBlob = (blob: AssetBlob): Uint8Array<ArrayBuffer> =>
  new Uint8Array("bytes" in blob ? blob.bytes : readFileSync(blob.file));

export type AssetBundle = {
  manifestText: string;
  manifestSha: string;
  blobs: Map<string, AssetBlob>;
  files: number;
  bytes: number;
};

export function buildAssetBundle(projectDir: string, assets: NonNullable<SproutboatConfig["assets"]>): AssetBundle {
  const dir = resolve(projectDir, assets.directory);
  if (!existsSync(dir))
    throw new CloudError(`assets.directory "${assets.directory}" not found; run your site build first`);
  const refusal = assetsRefusal(projectDir, assets.directory);
  if (refusal !== undefined) throw new CloudError(refusal);
  const files: Record<string, CloudAssetEntry> = walkAssets(dir);
  const manifest: Omit<AssetManifest, "files"> & { files: Record<string, CloudAssetEntry> } = {
    notFound: assets.not_found_handling ?? "none",
    runSproutFirst: assets.run_sprout_first ?? false,
    files,
  };
  const rules = readAssetRules(dir);
  const rulesRefusal = cloudRulesRefusal(rules);
  if (rulesRefusal !== undefined) throw new CloudError(rulesRefusal);
  if (rules.headers.length) manifest.headers = rules.headers;
  if (rules.redirects.length) manifest.redirects = rules.redirects;
  const blobs = new Map<string, AssetBlob>();
  let bytes = 0;
  for (const [key, entry] of Object.entries(files)) {
    const file = resolve(dir, `.${key}`);
    // The shared content-type table has no markdown; without a type the edge serves a .md twin as a download.
    if (/\.mdx?$/i.test(key)) entry.type = MARKDOWN_TYPE;
    blobs.set(entry.hash, { file });
    bytes += entry.size;
    if (COMPRESSIBLE.test(entry.type) && entry.size >= MIN_VARIANT_SOURCE) {
      const body = readFileSync(file);
      const candidates: ["br" | "gz", Uint8Array][] = [
        [
          "br",
          brotliCompressSync(body, {
            params: {
              [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
              [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.byteLength,
            },
          }),
        ],
        ["gz", gzipSync(body, { level: 9 })],
      ];
      for (const [encoding, compressed] of candidates) {
        if (compressed.byteLength > body.byteLength * 0.9) continue;
        const hash = createHash("sha256").update(compressed).digest("hex");
        entry[encoding] = { hash, size: compressed.byteLength };
        blobs.set(hash, { bytes: compressed });
      }
    }
  }
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  return {
    manifestText,
    manifestSha: createHash("sha256").update(manifestText).digest("hex"),
    blobs,
    files: Object.keys(files).length,
    bytes,
  };
}

export const SERVICE_BINDINGS_MIN_DATE = "2026-11-18";
/** From this compatibility date a Cloud worker's `env.ASSETS.fetch()` reads the files not in its module from the Cloud's
 * asset store, so a deploy no longer warns when they are too big to bake in. */
export const ASSETS_STORE_MIN_DATE = "2026-11-22";

export type ServiceRef = { binding: string; service: string };
type ServiceBindingEntry = { name: string; kind: "service"; resource_id: null; config: Record<string, never> };
export type ServiceWiring = { bindings: ServiceBindingEntry[]; services: Record<string, string> };

/** The app's limits from the settings file, `SPROUTBOAT_LIMITS_*` and Wrangler's `limits.cpu_ms`; sent only when non-empty. */
export type SpecLimits = { memory_mb?: number; wall_ms?: number; storage_mb?: number; cpu_ms?: number };

export type SpecExtras = {
  limits?: SpecLimits;
  services?: ServiceRef[];
  cloudBindings?: CloudBindings;
  compatibilityDate?: string;
  /**
   * Merged into the app's secrets, never replacing the set. A module deploy sends them as `secrets_patch.set` in its PUT;
   * a build deploy (whose spec is stored in plaintext) sets them with PATCH /v1/apps/<app>/secrets once the build is ready.
   */
  secrets?: Record<string, string>;
  /** Wrangler's `secrets.required` (wrangler.jsonc only), sent as `spec.required_secrets` when there are any: the Cloud refuses a deploy, and a secret delete, that would leave one unset. */
  requiredSecrets?: string[];
};

export function checkServiceBindings(project: string, services: ServiceRef[], compatibilityDate: string | undefined) {
  if (services.length === 0) return;
  for (const { binding, service } of services)
    if (service === project)
      throw new CloudError(
        `service binding ${binding} points at this app (${project}); an app cannot bind itself, bind a different app`,
      );
  if (compatibilityDate === undefined || compatibilityDate < SERVICE_BINDINGS_MIN_DATE)
    throw new CloudError(
      `service bindings between Cloud apps need compatibility_date ${SERVICE_BINDINGS_MIN_DATE} or later (the config has ${compatibilityDate ?? "none"}); set compatibility_date to ${SERVICE_BINDINGS_MIN_DATE} or later`,
    );
}

export async function resolveServiceBindings(
  call: CallFn,
  project: string,
  services: ServiceRef[],
): Promise<ServiceWiring | undefined> {
  if (services.length === 0) return undefined;
  const listed = (await call({ method: "GET", path: "/v1/apps" })).body?.apps;
  const ids = new Map<string, string>();
  for (const entry of Array.isArray(listed) ? listed : []) {
    const app = jsonObject(entry);
    if (app && isString(app.project) && isString(app.app_id)) ids.set(app.project, app.app_id);
  }
  const wiring: ServiceWiring = { bindings: [], services: {} };
  for (const { binding, service } of services) {
    const id = ids.get(service);
    if (id === undefined)
      throw new CloudError(
        `service binding ${binding} needs the app "${service}", which is not deployed in this team: deploy it first (run \`sproutboat deploy\` in its directory), then deploy ${project} again`,
      );
    wiring.bindings.push({ name: binding, kind: "service", resource_id: null, config: {} });
    wiring.services[binding] = id;
  }
  return wiring;
}

function applyExtras(
  spec: AppSpec | BuildSpec,
  wiring: ServiceWiring | undefined,
  secrets: Record<string, string> | undefined,
  mapped: CloudBindings | undefined,
  limits?: SpecLimits,
  requiredSecrets?: string[],
  /** The PUT of the operator path keeps the app's list when the key is absent, so it always says it (an empty list clears); a build's spec without the key already clears. */
  alwaysSendRequired = false,
) {
  if (limits && Object.keys(limits).length > 0) spec.limits = limits;
  if (requiredSecrets && (alwaysSendRequired || requiredSecrets.length > 0)) spec.required_secrets = requiredSecrets;
  const bindings: (RecordBinding | ServiceBindingEntry)[] = [...(mapped?.bindings ?? []), ...(wiring?.bindings ?? [])];
  if (bindings.length > MAX_BINDINGS)
    throw new CloudError(`the app has ${bindings.length} bindings; the Cloud takes at most ${MAX_BINDINGS}`);
  if (bindings.length > 0) spec.bindings = bindings;
  if (wiring) spec.services = wiring.services;
  if (mapped && mapped.crons.length > 0) spec.crons = mapped.crons;
  if (mapped && mapped.queue_consumers.length > 0) spec.queue_consumers = mapped.queue_consumers;
  if (secrets && Object.keys(secrets).length > 0) spec.secrets_patch = { set: secrets };
}

export type CloudDeployPlan = SpecExtras & {
  apiUrl: string;
  token: string;
  tokenFromEnv: boolean;
  /** The team the key belongs to, for the refused-key failure. */
  team?: string;
  tokenSource?: TokenSource;
  project: string;
  hosts: string[];
  unroute?: string[];
  modulePath: string;
  assets?: AssetBundle;
  noWait: boolean;
  waitMs?: number;
  pollMs?: number;
  /** Milliseconds to wait for the team's HTTPS certificate once the app is live (default 3 minutes). */
  certWaitMs?: number;
  certPollMs?: number;
};

/**
 * The state of the HTTPS certificate behind the printed URL, when the Cloud says. A team's first certificate (a wildcard for
 * <team>.sproutboat.app, ordered over DNS) takes about two minutes; until it is installed the URL fails the TLS handshake.
 * Absent from a result when the Cloud reports nothing (an older Cloud, or a name that is not under the team wildcard).
 */
export type CertOutcome = {
  /** unchecked: the Cloud could not be asked (the deploy itself succeeded). */
  state: "ready" | "pending" | "failed" | "unchecked";
  host: string;
  /** Why it failed (the issuer's last output, cut), when it did. */
  error: string | null;
  /** How long this deploy waited for it. */
  waitedMs: number;
};

export type CloudDeployResult = {
  created: boolean;
  generation: number;
  url: string | undefined;
  routes: string[];
  applied: boolean | "skipped";
  certificate?: CertOutcome;
};

type SpecAdditions = {
  bindings?: (RecordBinding | ServiceBindingEntry)[];
  services?: Record<string, string>;
  crons?: string[];
  queue_consumers?: RecordQueueConsumer[];
  secrets_patch?: { set: Record<string, string> };
  limits?: SpecLimits;
  required_secrets?: string[];
};
type HostsPatch = { add?: string[]; remove?: string[] };
type HostsField = { hosts_patch: HostsPatch } | { hosts: string[] };
type AppSpec = { module: { sha256: string }; assets_manifest_ref?: string } & HostsField & SpecAdditions;
type Call = { method: string; path: string; body?: BodyInit; json?: object; ok?: number[] };
type CallResult = { status: number; text: string; body?: JsonObject; headers: Headers };
type CallFn = (c: Call) => Promise<CallResult>;
export type CloudCredentials = Pick<CloudDeployPlan, "apiUrl" | "token" | "tokenFromEnv" | "team" | "tokenSource">;

/** A key over its request limit is told when to come back; a deploy waits and tries again instead of failing halfway through its uploads. */
const MAX_RATE_RETRIES = 5;
const MAX_RATE_WAIT_S = 65;

export type CallHooks = { sleep?: (ms: number) => Promise<void>; onWait?: (seconds: number, attempt: number) => void };

/** Seconds the Cloud asked for: the `retry-after` header, else `retry_after_s` or `retry_after` in the body. */
export function retryAfterSeconds(headers: Headers, body: JsonObject | undefined): number | undefined {
  const header = Number(headers.get("retry-after"));
  if (Number.isFinite(header) && header > 0) return Math.ceil(header);
  for (const v of [body?.retry_after_s, body?.retry_after]) if (isSafeInteger(v) && v > 0) return v;
  return undefined;
}

function endpointHost(apiUrl: string): string {
  try {
    return new URL(apiUrl).host;
  } catch {
    return apiUrl;
  }
}

export function makeCall(plan: CloudCredentials, hooks: CallHooks = {}): CallFn {
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const onWait =
    hooks.onWait ??
    ((seconds: number) =>
      process.stderr.write(dim(`  waiting  this key is over its request limit; retrying in ${seconds} s\n`)));
  return async (c) => {
    const headers = new Headers(authHeaders(plan.token));
    let body = c.body;
    if (c.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(c.json);
    } else if (body !== undefined) headers.set("content-type", "application/octet-stream");
    let response: Response;
    let text = "";
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetchMulti(`${plan.apiUrl}${c.path}`, { method: c.method, headers, body });
      } catch (error) {
        throw cannotReach(plan.apiUrl, error);
      }
      text = await response.text();
      // 429 is retried only when the caller did not list it as an answer it handles itself (domains and data routes do).
      if (response.status !== 429 || (c.ok ?? []).includes(429) || attempt >= MAX_RATE_RETRIES) break;
      const wait = retryAfterSeconds(response.headers, parseBody(text));
      if (wait === undefined || wait > MAX_RATE_WAIT_S) break;
      onWait(wait, attempt + 1);
      await sleep(wait * 1000);
    }
    const replyBody = parseBody(text);
    if (!response.ok && !(c.ok ?? []).includes(response.status)) {
      const message = explainApiFailure(response.status, text, plan.tokenFromEnv);
      if (response.status === 401) {
        const host = endpointHost(plan.apiUrl);
        const failure = plan.tokenFromEnv
          ? refusedEnvKey(plan.tokenSource ?? "SPROUTBOAT_API_TOKEN", host)
          : plan.team !== undefined
            ? refusedKey(plan.team, host)
            : { what: message };
        throw new KeyRefusedError(message, failure);
      }
      if (response.status === 403) {
        const need = isString(replyBody?.need) ? replyBody.need : undefined;
        const detail = isString(replyBody?.error) ? replyBody.error : undefined;
        if (detail !== undefined && (replyBody?.reason === "forbidden" || need !== undefined)) {
          const failure: Failure = {
            what: `${detail}${need === undefined ? "" : ` (needs ${need})`}`,
            why: "this key's role cannot do that; ask a team Owner or Admin, or use another team with --account",
          };
          throw new CloudError(message, failure);
        }
      }
      throw new CloudError(message);
    }
    return { status: response.status, text, body: replyBody, headers: response.headers };
  };
}

/** The routes after a change: removals first, then additions appended, what stays keeps its place (the Cloud's own rule). */
export const routesAfter = (live: string[], add: string[], remove: string[]): string[] => {
  const kept = live.filter((host) => !remove.includes(host));
  return [...kept, ...add.filter((host) => !kept.includes(host))];
};

/**
 * Add the deploy's own hosts to the app's routes, or take them out (`unroute`), and touch no other: `hosts` is the whole
 * list, so sending only the default host would unroute every custom domain. A Cloud that predates `hosts_patch` refuses
 * the key by name; then the live routes read at the start of this deploy are merged here and sent as `hosts`.
 */
async function sendWithHosts(
  plan: CloudCredentials,
  call: CallFn,
  wanted: string[],
  unroute: string[],
  live: string[],
  io: CloudIo,
  request: (hosts: HostsField) => Call,
): Promise<CallResult> {
  // `add` stays in the body when it is the only part (as every older CLI sent it); `remove` rides along only when there is one.
  const patch: HostsPatch = {};
  if (wanted.length > 0 || unroute.length === 0) patch.add = wanted;
  if (unroute.length > 0) patch.remove = unroute;
  const first = request({ hosts_patch: patch });
  const answer = await call({ ...first, ok: [...(first.ok ?? []), 400] });
  if (answer.status !== 400) return answer;
  const body = answer.body;
  if (body?.path === "kind") throw new BundleKindUnavailable(String(body.error));
  // A Cloud that predates secrets.required: sending the deploy without the list would drop the guard, so say so instead of going ahead.
  if (body?.path === "required_secrets" && String(body.error).startsWith("unknown key"))
    throw new CloudError(
      "this Cloud does not know secrets.required yet, so it cannot enforce it, and a deploy without it would leave the secrets unguarded; deploy again once the Cloud is updated, or remove `secrets.required` from the config",
    );
  if (body?.path !== "hosts_patch" || !String(body.error).startsWith("unknown key"))
    throw new CloudError(explainApiFailure(400, answer.text, plan.tokenFromEnv));
  reportOf(io).info("hosts", "this Cloud has no hosts_patch yet; sending its current routes back with this deploy's");
  return call(request({ hosts: routesAfter(live, wanted, unroute) }));
}

/**
 * A new app over the team's app limit is refused by the Cloud when the build is submitted, but by then the source and the assets are uploaded.
 * `GET /v1/limits` says up front (`new_app_refusal`, with the Cloud's own message), so stop before the first upload. A Cloud without the field,
 * a key that cannot read limits, or any trouble reading them: carry on, the write decides.
 */
async function refuseIfOverAppLimit(call: CallFn): Promise<void> {
  let reply: CallResult;
  try {
    reply = await call({ method: "GET", path: "/v1/limits", ok: [401, 403, 404, 429, 500, 502, 503] });
  } catch (error) {
    if (error instanceof EndpointRedirectError) throw error;
    return;
  }
  const refusal = reply.status === 200 ? jsonObject(reply.body?.new_app_refusal ?? null) : null;
  if (refusal && isString(refusal.message)) throw new CloudError(refusal.message);
}

async function resolveAssets(
  call: CallFn,
  plan: { project: string; assets?: AssetBundle },
  io: CloudIo,
): Promise<{ created: boolean; assetsRef: string | undefined; hosts: string[] }> {
  const current = await call({ method: "GET", path: `/v1/apps/${plan.project}`, ok: [404] });
  const created = current.status === 404;
  if (created) await refuseIfOverAppLimit(call);
  const live = jsonObject(current.body?.spec ?? null)?.hosts;
  const hosts = Array.isArray(live) ? live.filter(isString) : [];
  let assetsRef: string | undefined;
  if (plan.assets) {
    await pushAssets(call, plan.assets, io);
    assetsRef = `assets/${plan.assets.manifestSha}`;
  } else if (!created) {
    const spec = jsonObject(current.body?.spec ?? null);
    const ref = spec?.assets_manifest_ref;
    if (isString(ref)) {
      assetsRef = ref;
      reportOf(io).info("assets", `keeping the current ${ref.slice(0, 19)}`);
    }
  }
  return { created, assetsRef, hosts };
}

export async function waitForApply(
  call: CallFn,
  plan: { project: string; waitMs?: number; pollMs?: number },
  generation: number,
  io: CloudIo,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + (plan.waitMs ?? 120_000);
  reportOf(io).info("apply", `record generation ${generation} written; waiting for a host to apply it`);
  for (;;) {
    if (signal?.aborted)
      throw new Interrupted(`interrupted; generation ${generation} is saved and applies when a host is available`);
    const state = await call({ method: "GET", path: `/v1/apps/${plan.project}` });
    const apply = jsonObject(state.body?.apply ?? null);
    const phase = apply?.state;
    if (phase === "failed" || phase === "fenced")
      throw new CloudError(
        `the host did not apply generation ${generation} (${phase}): ${isString(apply?.error) ? apply.error : "no reason given"}`,
      );
    const applied = apply?.applied_generation;
    if (phase === "applied" && isSafeInteger(applied) && applied >= generation) return true;
    if (Date.now() >= deadline) return false;
    await io.sleep(plan.pollMs ?? 2000);
  }
}

export const CERT_WAIT_MS = 180_000;
const CERT_NOTE_EVERY_MS = 30_000;

/**
 * After the app is live: is the HTTPS certificate of its platform name installed? `GET /v1/apps/<app>` carries `routes[].cert` (pending, ready or
 * failed for a name under the team wildcard). Pending is waited for, up to `certWaitMs`, with a short progress line; failed is not (the issuer
 * retries after at least 10 minutes). Anything else the Cloud says, or nothing, is "no information": returns undefined and prints nothing.
 */
export async function waitForCertificate(
  call: CallFn,
  plan: { project: string; certWaitMs?: number; certPollMs?: number },
  host: string,
  io: CloudIo,
  signal?: AbortSignal,
): Promise<CertOutcome | undefined> {
  const started = Date.now();
  const deadline = started + (plan.certWaitMs ?? CERT_WAIT_MS);
  const zone = host.split(".").slice(1).join(".");
  let announced = false;
  let lastNote = started;
  for (;;) {
    let reply: CallResult;
    try {
      reply = await call({ method: "GET", path: `/v1/apps/${plan.project}`, ok: [404] });
    } catch (error) {
      if (error instanceof EndpointRedirectError) throw error;
      const why = error instanceof Error ? error.message : String(error);
      return { state: "unchecked", host, error: why, waitedMs: Date.now() - started };
    }
    const routes = Array.isArray(reply.body?.routes) ? reply.body.routes : [];
    const route = routes.map((entry) => jsonObject(entry)).find((entry) => entry?.key === host);
    const cert = jsonObject(route?.cert ?? null);
    const state = cert?.state;
    const waitedMs = Date.now() - started;
    if (route?.kind !== "platform" || (state !== "pending" && state !== "ready" && state !== "failed"))
      return undefined;
    if (state === "ready") {
      if (announced) reportOf(io).step("ok", "certificate", `ready for *.${zone} · ${formatSeconds(waitedMs)}`);
      return { state, host, error: null, waitedMs };
    }
    const error = isString(cert?.error) ? cert.error : null;
    if (state === "failed") return { state, host, error, waitedMs };
    if (!announced) {
      announced = true;
      reportOf(io).step(
        "wait",
        "certificate",
        `ordering for *.${zone} · a new team's first one takes about 3 minutes (waiting up to ${formatSeconds(plan.certWaitMs ?? CERT_WAIT_MS)})`,
      );
    } else if (Date.now() - lastNote >= CERT_NOTE_EVERY_MS) {
      lastNote = Date.now();
      reportOf(io).step("wait", "certificate", `still being issued · ${formatSeconds(waitedMs)}`);
    }
    if (signal?.aborted)
      throw new Interrupted(`interrupted; the app is live, its certificate for *.${zone} is still being issued`);
    if (Date.now() >= deadline) return { state: "pending", host, error: null, waitedMs };
    await io.sleep(Math.min(plan.certPollMs ?? 3000, Math.max(0, deadline - Date.now())));
  }
}

export async function deployToCloud(plan: CloudDeployPlan, io: CloudIo): Promise<CloudDeployResult> {
  const call = makeCall(plan);
  checkServiceBindings(plan.project, plan.services ?? [], plan.compatibilityDate);
  const wiring = await resolveServiceBindings(call, plan.project, plan.services ?? []);
  const { created, assetsRef, hosts: liveHosts } = await resolveAssets(call, plan, io);

  const bytes = new Uint8Array(readFileSync(plan.modulePath));
  const sha = createHash("sha256").update(bytes).digest("hex");
  reportOf(io).step("ok", "uploaded", `module ${sha.slice(0, 12)} · ${formatKiB(bytes.byteLength)}`);
  reportOf(io).info("hash", `module ${sha}`);
  await call({ method: "PUT", path: `/v1/modules/${sha}`, body: bytes });

  const put = await sendWithHosts(plan, call, plan.hosts, plan.unroute ?? [], liveHosts, io, (hosts) => {
    const spec: AppSpec = { module: { sha256: sha }, ...hosts };
    if (assetsRef !== undefined) spec.assets_manifest_ref = assetsRef;
    applyExtras(spec, wiring, plan.secrets, plan.cloudBindings, plan.limits, plan.requiredSecrets ?? [], true);
    return { method: "PUT", path: `/v1/apps/${plan.project}`, json: spec };
  });
  const generation = put.body?.record_generation;
  if (!isSafeInteger(generation)) throw new CloudError("the Cloud's reply carried no record generation");
  for (const message of replyWarnings(put.body)) reportOf(io).warn(message);
  const url = plan.hosts[0] === undefined ? undefined : `https://${plan.hosts[0]}`;
  const routes = routesAfter(liveHosts, plan.hosts, plan.unroute ?? []);
  if (plan.noWait) return { created, generation, url, routes, applied: "skipped" };

  const applied = await waitForApply(call, plan, generation, io);
  const certificate =
    applied === true && plan.hosts[0] !== undefined
      ? await waitForCertificate(call, plan, plan.hosts[0], io)
      : undefined;
  return { created, generation, url, routes, applied, certificate };
}

async function pushAssets(call: CallFn, bundle: AssetBundle, io: CloudIo): Promise<void> {
  const hashes = [...bundle.blobs.keys()];
  const missingBody = (await call({ method: "POST", path: "/v1/assets/missing", json: { sha256: hashes } })).body
    ?.missing;
  const missing = Array.isArray(missingBody) ? missingBody.filter(isString) : [];
  const queue = [...missing];
  let uploaded = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let hash = queue.shift(); hash !== undefined; hash = queue.shift()) {
        const blob = bundle.blobs.get(hash);
        if (blob === undefined) throw new CloudError("the Cloud asked for a blob the manifest does not list");
        await call({
          method: "PUT",
          path: `/v1/assets/blobs/${hash}`,
          body: readAssetBlob(blob),
        });
        uploaded++;
      }
    }),
  );
  await call({
    method: "PUT",
    path: `/v1/assets/manifests/${bundle.manifestSha}`,
    body: new TextEncoder().encode(bundle.manifestText),
  });
  reportOf(io).step("ok", "assets", `${bundle.files} files · ${uploaded} of ${hashes.length} blobs uploaded`);
  reportOf(io).info("hash", `assets manifest ${bundle.manifestSha}`);
}

export type ModuleInputs = {
  project: string;
  emit: () => Promise<string>;
  sproutd?: string;
  generation?: string;
  out: string;
  bun: string;
  /** Where the reuse record and the module it describes live (the build folder): without it, every build compiles. */
  cacheDir?: string;
};

export type ModuleCompile = {
  /** The module: `out`, or the intact one in `cacheDir` when nothing that feeds it changed. */
  modulePath: string;
  reused: boolean;
};

/** One link job peaks around 150 MB on a large app (doc 104 section 2.2); 400 MB leaves room so an 8 GB box does not OOM. */
export const LINK_JOB_MEMORY_MB = 400;

/**
 * How many parts of a split link to compile at once: one per core, capped by free memory (doc 104 fix 1). The floor of
 * one job keeps the count valid on a machine with little free memory; the split still lowers the link's own peak.
 */
export function linkJobs(cores: number, freeBytes: number, perJobMb = LINK_JOB_MEMORY_MB): number {
  const byCores = Number.isFinite(cores) ? Math.max(1, Math.floor(cores)) : 1;
  if (!Number.isFinite(freeBytes)) return 1;
  const byMemory = Math.floor(freeBytes / (perJobMb * 1024 * 1024));
  return Math.max(1, Math.min(byCores, Number.isNaN(byMemory) ? 0 : byMemory));
}

/**
 * Memory the link can use, in bytes, with the cache counted as reclaimable: Linux's MemAvailable and macOS's inactive
 * and speculative pages. `freemem()` alone reads a few hundred MB on a warm Mac while several GiB are available, which
 * would cap the jobs at one (doc 104's cap is for a box that is really small).
 */
export function linkFreeBytes(): number {
  if (process.platform === "linux") {
    const proc = procAvailableBytes();
    const available = proc ?? freemem();
    const cgroup = cgroupHeadroomFrom(readTextIfPresent("/proc/self/cgroup"));
    return cgroup === undefined ? available : Math.min(available, cgroup);
  }
  if (process.platform === "darwin") {
    try {
      const p = Bun.spawnSync(["vm_stat"], { stdout: "pipe", stderr: "pipe" });
      if (p.exitCode === 0) {
        const available = darwinAvailableBytes(p.stdout.toString());
        if (available !== undefined) return available;
      }
    } catch {
      // No vm_stat: fall through to the standard reading.
    }
  }
  return freemem();
}

function readTextIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Linux's MemAvailable, which counts reclaimable page cache; `/proc/meminfo` is absent in a few containers. */
function procAvailableBytes(): number | undefined {
  const meminfo = readTextIfPresent("/proc/meminfo");
  const available = meminfo === undefined ? undefined : /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo);
  return available ? Number(available[1]) * 1024 : undefined;
}

/**
 * Room left under the cgroup's memory limit (v2 `memory.max` minus `memory.current`); `max` or an unreadable file
 * means the cgroup has no limit of its own. A build inside a 1 GB container must not plan eight link jobs because the
 * host has 16 GB.
 */
export function cgroupHeadroom(max: string | undefined, current: string | undefined): number | undefined {
  const limit = max?.trim();
  if (limit === undefined || limit === "" || limit === "max") return undefined;
  const bytes = Number(limit);
  const used = Number(current);
  if (!Number.isFinite(bytes) || !Number.isFinite(used)) return undefined;
  return Math.max(0, bytes - used);
}

/** The cgroup v2 root; `/proc/self/cgroup`'s `0::/path` is relative to it. */
const CGROUP_ROOT = "/sys/fs/cgroup";

/**
 * The tightest room under any cgroup limit that applies to this process: its own cgroup (v2 `0::/path` in
 * `/proc/self/cgroup`) and each ancestor up to the root. `memory.current` counts page cache, so a busy container reads
 * low; that is the safe direction. cgroup v1 is not read (old hosts only, same effect as no limit found here).
 */
export function cgroupHeadroomFrom(
  selfCgroup: string | undefined,
  root: string = CGROUP_ROOT,
  read: (path: string) => string | undefined = readTextIfPresent,
): number | undefined {
  const own = /^0::(\S*)$/m.exec(selfCgroup ?? "")?.[1];
  if (own === undefined) return undefined;
  const base = resolve(root);
  const start = resolve(base, `.${own}`);
  if (start !== base && !start.startsWith(`${base}${sep}`)) return undefined;
  let headroom: number | undefined;
  for (let dir = start; ; dir = dirname(dir)) {
    const here = cgroupHeadroom(read(join(dir, "memory.max")), read(join(dir, "memory.current")));
    if (here !== undefined) headroom = headroom === undefined ? here : Math.min(headroom, here);
    if (dir === base) break;
  }
  return headroom;
}

/** macOS `vm_stat`: free, inactive, speculative and purgeable pages are the memory a new process can get. */
export function darwinAvailableBytes(vmStat: string): number | undefined {
  const size = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1] ?? 0);
  if (size === 0) return undefined;
  let pages = 0;
  let found = false;
  for (const label of ["Pages free", "Pages inactive", "Pages speculative", "Pages purgeable"]) {
    const pagesOf = new RegExp(`^${label}:\\s+(\\d+)\\.?$`, "m").exec(vmStat);
    if (pagesOf === null) continue;
    found = true;
    pages += Number(pagesOf[1]);
  }
  return found ? pages * size : undefined;
}

/** The settings the CLI fills in; a closed shape so an env name cannot be misspelled in passing. */
export type LinkEnv = { SPROUTD_LINK_SPLIT_KB?: string; SPROUTD_LINK_JOBS?: string };

/** The split size as the compile will see it: the user's value wins, else the default the CLI fills in. */
export function linkSplitKb(env: Record<string, string | undefined> = process.env): string {
  return env.SPROUTD_LINK_SPLIT_KB ?? "1024";
}

/**
 * The split link settings the Cloud's builder passes to sproutd (SPROUTD_LINK_SPLIT_KB=1024, one part per core), only
 * where the caller left them unset: an explicit value in the environment wins, including `0` to link as one unit.
 */
export function linkDefaultEnv(
  env: Record<string, string | undefined> = process.env,
  cores = availableParallelism(),
  freeBytes = linkFreeBytes(),
): LinkEnv {
  const defaults: LinkEnv = {};
  if (env.SPROUTD_LINK_SPLIT_KB === undefined) defaults.SPROUTD_LINK_SPLIT_KB = "1024";
  if (env.SPROUTD_LINK_JOBS === undefined) defaults.SPROUTD_LINK_JOBS = String(linkJobs(cores, freeBytes));
  return defaults;
}

/**
 * Operators only: compile the app into a module the way tools/sbcloud-deploy does, the CLI's standalone emit and
 * then sproutd's compile-app against a built generation. Regular deploys send the source to the Cloud to build.
 * With `cacheDir`, an unchanged input digest reuses the module a previous build left there instead of compiling.
 */
export async function compileModule(input: ModuleInputs): Promise<ModuleCompile> {
  const { sproutd, generation } = input;
  if (!sproutd || !generation)
    throw new CloudError(
      [
        "compiling a module here needs both a sproutd checkout and a built generation (operators only):",
        "  sproutboat deploy --sproutd <sproutd checkout> --generation <built generation>",
        "  (or SPROUTBOAT_SPROUTD and SPROUTBOAT_GENERATION in the environment)",
        "Regular deploys are built by the Cloud: run `sproutboat deploy` without these flags.",
      ].join("\n"),
    );
  const compiler = resolve(sproutd, "build/compile-app.ts");
  if (!existsSync(compiler)) throw new CloudError(`${compiler} not found (--sproutd)`);
  if (!existsSync(resolve(generation, "manifest.json")))
    throw new CloudError(`${resolve(generation)} is not a built generation (--generation)`);
  const unit = await input.emit();
  // The Cloud's builder links the app's C as parallel parts (SPROUTD_LINK_SPLIT_KB=1024, SPROUTD_LINK_JOBS=cores);
  // without it the CLI's link runs as one translation unit on one core (doc 104). Same flags, same bytes as the
  // Cloud's split link at one job, and the user can still override either setting, or set SPROUTD_LINK_SPLIT_KB=0.
  const link = linkDefaultEnv();
  const cacheDir = input.cacheDir;
  const digest = cacheDir === undefined ? undefined : reuseDigest(input, unit, sproutd, generation, link);
  const cached = cacheDir === undefined || digest === undefined ? undefined : reusableModule(cacheDir, digest);
  if (cached !== undefined) return { modulePath: cached, reused: true };
  const run = Bun.spawnSync([input.bun, compiler, resolve(generation), unit, input.out, "--name", input.project], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...link },
  });
  const stdout = run.stdout.toString();
  if (run.exitCode !== 0)
    throw new CloudError(
      `the compile was not admitted (exit ${run.exitCode}):\n${(stdout + run.stderr.toString()).trim().slice(-2000)}`,
    );
  if (!existsSync(input.out) || Bun.file(input.out).size === 0)
    throw new CloudError(`the compiler reported success but wrote no module to ${input.out}`);
  // Record only when the inputs are the same after the compile as before it: an input rewritten while the compile ran
  // (overlapping saves, a sproutd checkout or generation changed mid-build) would otherwise be recorded under the old
  // digest, and a later revert would reuse a module built from the newer input (review 112).
  if (cacheDir !== undefined && digest !== undefined && reuseDigest(input, unit, sproutd, generation, link) === digest)
    recordModule(cacheDir, digest, input.out, CLI_VERSION);
  return { modulePath: input.out, reused: false };
}

/** The digest, or undefined on any doubt: a cache that cannot prove a match must not skip a compile. */
function reuseDigest(
  input: ModuleInputs,
  unit: string,
  sproutd: string,
  generation: string,
  link: LinkEnv,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  try {
    return moduleInputDigest({
      cliVersion: CLI_VERSION,
      project: input.project,
      unit,
      target: { kind: "checkout", sproutd, generation },
      // The split size as the compile sees it: the user's value wins, else the default the CLI fills in.
      splitKb: link.SPROUTD_LINK_SPLIT_KB ?? linkSplitKb(env),
      bun: { path: input.bun, version: process.versions.bun ?? "node" },
      env,
    });
  } catch {
    return undefined;
  }
}

/** The Cloud accepts a source of at most 8 MiB. */
export const SOURCE_MAX_BYTES = 8 * 1024 * 1024;

export class Interrupted extends CloudError {}

/** The Cloud does not take `kind: "bundle"` from this team right now (an older Cloud, the kind switched off, or no builder with the emitter yet): the legacy upload still works. */
export class BundleKindUnavailable extends CloudError {}

/** Code modules of a bundle upload and the legacy generated source are all UTF-8 text, sent as sources by digest. */
type Upload = { name: string; type: string; bytes: Uint8Array<ArrayBuffer>; sha: string };
function prepareUploads(plan: BuildPlan): Upload[] {
  const sources: Omit<Upload, "sha">[] =
    plan.bundle !== undefined
      ? plan.bundle.modules.map((m) => ({ name: m.name, type: m.type, bytes: new TextEncoder().encode(m.content) }))
      : [{ name: "sprout.generated.js", type: "generated", bytes: new Uint8Array(readFileSync(plan.sourcePath!)) }];
  return sources.map((s) => {
    if (s.bytes.byteLength > SOURCE_MAX_BYTES)
      throw new CloudError(
        `the bundled source is ${(s.bytes.byteLength / 1048576).toFixed(1)} MiB; the Cloud accepts at most 8 MiB`,
      );
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(s.bytes);
    } catch {
      throw new CloudError("the bundled source is not valid UTF-8");
    }
    return { ...s, sha: createHash("sha256").update(s.bytes).digest("hex") };
  });
}

type BuildSpec = { assets_manifest_ref?: string } & HostsField & SpecAdditions;
type BuildCli = { version: string; runtime?: string; toolchain?: string };

export type BuildPlan = CloudCredentials &
  SpecExtras & {
    project: string;
    hosts: string[];
    unroute?: string[];
    /** The legacy upload: the generated source the CLI emitted (`kind: "generated"`). */
    sourcePath?: string;
    /** The one deploy format: modules and Cloudflare-shaped metadata, emitted and compiled by the Cloud (`kind: "bundle"`). One of the two. */
    bundle?: BundleUpload;
    cli: BuildCli;
    assets?: AssetBundle;
    noWait: boolean;
    waitMs?: number;
    pollMs?: number;
    /** Milliseconds to wait for the team's HTTPS certificate once the app is live (default 3 minutes). */
    certWaitMs?: number;
    certPollMs?: number;
    retryMs?: number;
    maxReconnects?: number;
  };

export type BuildView = {
  id: string;
  state: string;
  cached: boolean;
  position: number | null;
  waiting: string | null;
  error: { code?: string; message: string } | null;
  recordGeneration: number | undefined;
  stats: { wallMs: number | null; peakMemoryBytes: number | null };
};

export type BuildDeployResult = {
  created: boolean;
  generation: number | undefined;
  url: string | undefined;
  routes: string[];
  applied: boolean | "skipped";
  certificate?: CertOutcome;
  buildId: string;
  build: BuildView;
};

const int = (value: JsonValue | undefined): number | null => (isSafeInteger(value) ? value : null);

export function replyWarnings(body: JsonObject | undefined): string[] {
  const list = body?.warnings;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const message = jsonObject(entry)?.message;
    return isString(message) ? [message] : [];
  });
}

export function parseBuildView(body: JsonObject | undefined): BuildView {
  const id = body?.id;
  const state = body?.state;
  if (!isString(id) || !isString(state)) throw new CloudError("the Cloud's reply was not a build");
  const error = jsonObject(body?.error ?? null);
  const stats = jsonObject(body?.stats ?? null);
  return {
    id,
    state,
    cached: body?.cached === true,
    position: int(body?.position),
    waiting: isString(body?.waiting) ? body.waiting : null,
    error:
      error && isString(error.message)
        ? { code: isString(error.code) ? error.code : undefined, message: error.message }
        : null,
    recordGeneration: isSafeInteger(body?.record_generation) ? body.record_generation : undefined,
    stats: {
      wallMs: int(stats?.wall_ms),
      peakMemoryBytes: int(stats?.peak_memory_bytes),
    },
  };
}

/** The named steps of a Cloud build (Initializing build environment ... Deploying), as the control plane sends them: a heading when the log moves to a new step and a summary of the times at the end. */
type BuildStepRow = { key: string; label: string; state: string; ms: number | null };
const STEP_FALLBACK = new Map([
  ["init", "Initializing build environment"],
  ["clone", "Cloning git repository"],
  ["install", "Installing dependencies"],
  ["build", "Building application"],
  ["compile", "Compiling"],
  ["deploy", "Deploying"],
]);

export class BuildStepLog {
  private current: string | null = null;
  private rows: BuildStepRow[] = [];

  /** The latest `steps` frame (replaces the last). Anything that is not a list of steps is ignored. */
  update(body: JsonObject | undefined): void {
    const list = body?.steps;
    if (!Array.isArray(list)) return;
    this.rows = list.flatMap((raw) => {
      const o = jsonObject(raw);
      return o && isString(o.key) && isString(o.state)
        ? [
            {
              key: o.key,
              label: isString(o.label) ? o.label : (STEP_FALLBACK.get(o.key) ?? o.key),
              state: o.state,
              ms: int(o.ms),
            },
          ]
        : [];
    });
  }

  /** One part of a log frame (`{step, text}`): the lines to print, with the step's heading first when the log has just moved to it. */
  part(stepKey: string, text: string): string[] {
    const out: string[] = [];
    if (stepKey !== this.current) {
      this.current = stepKey;
      out.push(step(this.rows.find((r) => r.key === stepKey)?.label ?? STEP_FALLBACK.get(stepKey) ?? stepKey));
    }
    out.push(...formatLogLines(text));
    return out;
  }

  /** What each step took, printed once when the build is over; nothing for a Cloud that sends no steps. */
  summary(): string[] {
    const dur = (ms: number | null) => (ms === null ? "" : `  ${formatSeconds(ms)}`);
    return this.rows
      .filter((r) => r.state !== "pending" && r.state !== "skipped")
      .map((r) =>
        r.state === "failed"
          ? rose(`✗ ${r.label}${dur(r.ms)}`)
          : r.state === "canceled"
            ? dim(`- ${r.label}${dur(r.ms)}`)
            : ok(`${r.label}${dur(r.ms)}`),
      );
  }
}

export type SseFrame = { event: string; id?: string; data: string };
export type SseParse = { frames: SseFrame[]; rest: string };

/** Split a Server-Sent Events buffer into complete frames; the unfinished tail comes back as `rest`. */
export function parseSseFrames(buffer: string): SseParse {
  const text = buffer.replace(/\r\n/g, "\n");
  const parts = text.split("\n\n");
  const rest = parts.pop() ?? "";
  const frames: SseFrame[] = [];
  for (const part of parts) {
    let event = "message";
    let id: string | undefined;
    const data: string[] = [];
    let seen = false;
    for (const line of part.split("\n")) {
      if (line === "" || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "id") id = value;
      else if (field === "data") data.push(value);
      else continue;
      seen = true;
    }
    if (seen) frames.push({ event, id, data: data.join("\n") });
  }
  return { frames, rest };
}

/**
 * `sproutboat delete` on the Cloud: DELETE /v1/apps/<app>. The app is marked deleted and the Cloud removes it from its host, so it stops
 * serving shortly after. A key with only app:delete_own may delete apps that key created; any other app of the team needs app:delete.
 * Returns false when the team has no such app (already gone).
 */
export async function deleteCloudApp(credentials: CloudCredentials, project: string): Promise<boolean> {
  if (!CLOUD_PROJECT_RE.test(project))
    throw new CloudError(
      `"${project}" is not a valid Cloud app name (3 to ${APP_NAME_MAX} characters: lowercase letters, digits, dashes)`,
    );
  const reply = await makeCall(credentials)({ method: "DELETE", path: `/v1/apps/${project}`, ok: [403, 404] });
  if (reply.status === 404) return false;
  if (reply.status === 403) {
    const need = isString(reply.body?.need) ? reply.body.need : "app:delete";
    throw new CloudError(
      `this key cannot delete ${project} (needs ${need}): a key with app:delete_own may delete only the apps that key created; ask a team Owner or Admin, use another key, or delete it in the dashboard (the sprout's Settings)`,
    );
  }
  return true;
}

export async function cancelCloudBuild(credentials: CloudCredentials, id: string): Promise<BuildView> {
  const reply = await makeCall(credentials)({ method: "DELETE", path: `/v1/builds/${id}` });
  return parseBuildView(reply.body);
}

const TERMINAL = new Set(["ready", "failed", "canceled"]);

/** Follow a build to its end: the event stream (resumed with ?after= when it drops), then plain polling. */
async function followBuild(
  plan: Pick<BuildPlan, "apiUrl" | "token" | "tokenFromEnv" | "retryMs" | "maxReconnects" | "pollMs">,
  call: CallFn,
  first: BuildView,
  io: CloudIo,
  onState: (state: string, position: number | null, waiting: string | null) => void,
  signal: AbortSignal | undefined,
  onLog?: (line: string) => void,
): Promise<BuildView> {
  const report = reportOf(io);
  const emitLog = onLog ?? ((line: string) => report.detail(line));
  const headers = new Headers(authHeaders(plan.token));
  headers.set("accept", "text/event-stream");
  let lastSeq = 0;
  const steps = new BuildStepLog();
  let reconnects = 0;
  const limit = plan.maxReconnects ?? 5;
  while (reconnects <= limit) {
    if (signal?.aborted) throw new Interrupted("build canceled");
    if (reconnects > 0) await io.sleep(plan.retryMs ?? 500);
    reconnects++;
    let response: Response;
    try {
      response = await fetchMulti(`${plan.apiUrl}/v1/builds/${first.id}/events?after=${lastSeq}`, { headers, signal });
    } catch (error) {
      if (signal?.aborted) throw new Interrupted("build canceled");
      if (error instanceof RedirectRefusedError) throw new EndpointRedirectError(error.message);
      continue;
    }
    if (response.status === 401 || response.status === 403)
      throw new CloudError(explainApiFailure(response.status, await response.text(), plan.tokenFromEnv));
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      continue;
    }
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for await (const chunk of response.body) {
        pending += decoder.decode(chunk, { stream: true });
        const parsed = parseSseFrames(pending);
        pending = parsed.rest;
        for (const frame of parsed.frames) {
          const body = parseBody(frame.data);
          if (frame.event === "state") {
            onState(
              isString(body?.state) ? body.state : "",
              int(body?.position),
              isString(body?.waiting) ? body.waiting : null,
            );
          } else if (frame.event === "steps") {
            steps.update(body);
          } else if (frame.event === "log") {
            const seq = Number(frame.id);
            if (Number.isFinite(seq)) {
              if (seq <= lastSeq) continue;
              lastSeq = seq;
            }
            const parts = Array.isArray(body?.parts)
              ? body.parts.flatMap((p) => {
                  const o = jsonObject(p);
                  return o && isString(o.text) && isString(o.step) ? [{ step: o.step, text: o.text }] : [];
                })
              : [];
            // A Cloud with steps sends each line with its step; an older one only the chunk.
            if (parts.length) for (const p of parts) for (const line of steps.part(p.step, p.text)) emitLog(line);
            else if (isString(body?.text)) for (const line of formatLogLines(body.text)) emitLog(line);
          } else if (frame.event === "done") {
            for (const line of steps.summary()) emitLog(line);
            return parseBuildView(body);
          } else if (frame.event === "error") {
            throw new CloudError(
              isString(body?.message) ? body.message : isString(body?.error) ? body.error : "the build stream failed",
            );
          }
        }
      }
    } catch (error) {
      if (error instanceof CloudError) throw error;
      if (signal?.aborted) throw new Interrupted("build canceled");
    }
  }
  for (;;) {
    if (signal?.aborted) throw new Interrupted("build canceled");
    const view = parseBuildView((await call({ method: "GET", path: `/v1/builds/${first.id}` })).body);
    onState(view.state, view.position, view.waiting);
    if (TERMINAL.has(view.state)) return view;
    await io.sleep(plan.pollMs ?? 2000);
  }
}

/** Follow a build already running (or finished) by id, from its first log line (`deployments tail <id>`). Never cancels
 * it: an abort only stops following (it throws Interrupted). */
export async function tailBuild(
  credentials: CloudCredentials,
  id: string,
  io: CloudIo,
  signal?: AbortSignal,
  tune: Pick<BuildPlan, "retryMs" | "maxReconnects" | "pollMs"> = {},
): Promise<BuildView> {
  const call = makeCall(credentials);
  const reply = await call({ method: "GET", path: `/v1/builds/${encodeURIComponent(id)}`, ok: [404] });
  if (reply.status === 404)
    throw new CloudError(`no deployment "${id}" in this team; \`sproutboat deployments list\` shows the ids`);
  const first = parseBuildView(reply.body);
  const report = reportOf(io);
  let shown: string | undefined;
  const onState = (state: string, position: number | null, waiting: string | null) => {
    if (state === "" || TERMINAL.has(state)) return;
    const value = formatBuildState(state, position, waiting);
    const key = value ?? "";
    if (key === shown) return;
    if (shown !== undefined && value === undefined) {
      shown = key;
      return;
    }
    shown = key;
    report.step("wait", "building", value);
  };
  onState(first.state, first.position, first.waiting);
  return followBuild({ ...credentials, ...tune }, call, first, io, onState, signal, (line) => io.log(line));
}

/**
 * Secrets of a build deploy: the app record exists now, so merge them with PATCH /v1/apps/<app>/secrets (set only,
 * nothing removed) and return the newer record generation to wait for. The app is briefly live before they land.
 */
async function patchSecretsAfterBuild(
  call: CallFn,
  project: string,
  secrets: Record<string, string>,
  built: number,
  io: CloudIo,
): Promise<number> {
  const names = Object.keys(secrets);
  const reply = await call({ method: "PATCH", path: `/v1/apps/${project}/secrets`, json: { set: secrets }, ok: [403] });
  if (reply.status === 403)
    throw new CloudError(
      `generation ${built} is deployed, but its secrets were not set: this key lacks the secret:write permission; set them with a key that has it (\`sproutboat secrets put\`)`,
    );
  const next = reply.body?.record_generation;
  if (!isSafeInteger(next)) throw new CloudError("the Cloud's reply to the secrets write carried no record generation");
  reportOf(io).step("ok", "secrets", `${names.length} set (${names.join(", ")}) · generation ${next}`);
  return next;
}

function explainBuildRefusal(result: CallResult): string {
  const body = result.body;
  const reason = body?.reason;
  const message = isString(body?.message) ? body.message : isString(body?.error) ? body.error : `HTTP ${result.status}`;
  if (result.status === 503) {
    if (reason === "builds-disabled") return "this Cloud cannot build right now: builds are not enabled on it";
    if (reason === "no-builder")
      return "this Cloud cannot build right now: no builder is available; try again in a few minutes";
    return `this Cloud cannot build right now: ${message}`;
  }
  return message;
}

export async function buildAndDeploy(plan: BuildPlan, io: CloudIo, signal?: AbortSignal): Promise<BuildDeployResult> {
  const call = makeCall(plan);
  const report = reportOf(io);
  if ((plan.bundle === undefined) === (plan.sourcePath === undefined))
    throw new CloudError("a build deploy needs a bundle or a generated source, and not both");
  const uploads = prepareUploads(plan);

  // Everything that can refuse the deploy runs before the first upload or write.
  checkServiceBindings(plan.project, plan.services ?? [], plan.compatibilityDate);
  const secretNames = Object.keys(plan.secrets ?? {});
  // A bundle carries its secrets in the build (sealed by the Cloud, landed with it); the legacy upload sets them after.
  if (secretNames.length > 0 && plan.noWait && plan.bundle === undefined)
    throw new CloudError(
      "--secrets-file is applied once the build is ready, so it cannot be combined with --no-wait; drop --no-wait, or set the secrets afterwards with `sproutboat secrets put`",
    );
  // The Cloud resolves a bundle's service bindings itself, inside the team.
  const wiring =
    plan.bundle === undefined ? await resolveServiceBindings(call, plan.project, plan.services ?? []) : undefined;
  const { created, assetsRef, hosts: liveHosts } = await resolveAssets(call, plan, io);

  const missingBody = (
    await call({ method: "POST", path: "/v1/sources/missing", json: { sha256: uploads.map((u) => u.sha) } })
  ).body?.missing;
  for (const upload of uploads) {
    const needed = Array.isArray(missingBody) && missingBody.includes(upload.sha);
    const what = plan.bundle === undefined ? "source" : upload.name;
    const value = `${what} ${upload.sha.slice(0, 12)} · ${formatKiB(upload.bytes.byteLength)}`;
    if (needed) {
      report.step("ok", "uploaded", value);
      await call({ method: "PUT", path: `/v1/sources/${upload.sha}`, body: upload.bytes });
    } else report.step("skip", "uploaded", `${value} · unchanged`);
    report.info("hash", `${what} ${upload.sha}`);
  }

  const cli: BuildCli = { version: plan.cli.version };
  if (plan.cli.runtime) cli.runtime = plan.cli.runtime;
  if (plan.cli.toolchain) cli.toolchain = plan.cli.toolchain;
  const build = { v: 1, name: plan.project, cli };
  // The routes are merged when the build is applied, minutes from now, so one added meanwhile is kept too.
  const accepted = await sendWithHosts(plan, call, plan.hosts, plan.unroute ?? [], liveHosts, io, (hosts) => {
    const spec: BuildSpec = { ...hosts };
    if (assetsRef !== undefined) spec.assets_manifest_ref = assetsRef;
    // The build spec is stored in plaintext by the Cloud: secrets never go in it (they follow the build, below).
    if (plan.bundle === undefined)
      applyExtras(spec, wiring, undefined, plan.cloudBindings, plan.limits, plan.requiredSecrets);
    // A bundle's bindings, crons, queue consumers and services come from its metadata: the Cloud refuses them in the spec.
    else {
      if (plan.limits && Object.keys(plan.limits).length > 0) spec.limits = plan.limits;
      if (plan.requiredSecrets && plan.requiredSecrets.length > 0) spec.required_secrets = plan.requiredSecrets;
    }
    const json =
      plan.bundle === undefined
        ? { source_sha256: uploads[0]!.sha, kind: "generated", build, spec }
        : {
            kind: "bundle",
            bundle: {
              main_module: plan.bundle.mainModule,
              modules: plan.bundle.modules.map((m, i) => ({ name: m.name, type: m.type, sha256: uploads[i]!.sha })),
              metadata: plan.bundle.metadata,
            },
            build,
            spec,
          };
    return { method: "POST", path: `/v1/apps/${plan.project}/builds`, json, ok: [429, 503] };
  });
  if (plan.bundle !== undefined && accepted.status === 503 && accepted.body?.reason === "no-bundle-builder")
    throw new BundleKindUnavailable(explainBuildRefusal(accepted));
  if (accepted.status === 429 || accepted.status === 503) throw new CloudError(explainBuildRefusal(accepted));
  let view = parseBuildView(accepted.body);
  for (const message of replyWarnings(accepted.body)) report.warn(message);
  const url = plan.hosts[0] === undefined ? undefined : `https://${plan.hosts[0]}`;
  const routes = routesAfter(liveHosts, plan.hosts, plan.unroute ?? []);

  let shown: string | undefined;
  const onState = (state: string, position: number | null, waiting: string | null) => {
    if (state === "" || TERMINAL.has(state)) return;
    const value = formatBuildState(state, position, waiting);
    const key = value ?? "";
    if (key === shown) return;
    if (shown !== undefined && value === undefined) {
      shown = key;
      return;
    }
    shown = key;
    report.step("wait", "building", value);
  };

  if (!TERMINAL.has(view.state)) {
    onState(view.state, view.position, view.waiting);
    if (plan.noWait)
      return { created, generation: undefined, url, routes, applied: "skipped", buildId: view.id, build: view };
    try {
      view = await followBuild(plan, call, view, io, onState, signal);
    } catch (error) {
      if (error instanceof Interrupted) {
        try {
          await cancelCloudBuild(plan, view.id);
        } catch (cancelError) {
          if (cancelError instanceof EndpointRedirectError)
            throw new EndpointRedirectError(`${cancelError.message}; the build was not canceled and keeps running`);
          // Otherwise the cancel is best effort; the build ends on its own.
        }
      }
      throw error;
    }
  }
  if (view.state === "canceled") throw new CloudError(`build canceled${view.error ? `: ${view.error.message}` : ""}`);
  if (view.state === "failed") {
    const { peakMemoryBytes } = view.stats;
    if (peakMemoryBytes !== null) report.step("fail", "built", `peak memory ${formatMB(peakMemoryBytes)}`);
  }
  if (view.state === "failed") throw new CloudError(`build failed: ${buildFailureText(view.error)}`);
  report.step("ok", "built", formatBuildSummary(view));
  let generation = view.recordGeneration;
  if (generation === undefined) throw new CloudError("the Cloud's reply carried no record generation");
  if (secretNames.length > 0 && plan.bundle === undefined) {
    generation = await patchSecretsAfterBuild(call, plan.project, plan.secrets!, generation, io);
  }
  if (plan.noWait) return { created, generation, url, routes, applied: "skipped", buildId: view.id, build: view };
  const applied = await waitForApply(call, plan, generation, io, signal);
  const certificate =
    applied === true && plan.hosts[0] !== undefined
      ? await waitForCertificate(call, plan, plan.hosts[0], io, signal)
      : undefined;
  return { created, generation, url, routes, applied, certificate, buildId: view.id, build: view };
}
