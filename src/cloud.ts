/** Sproutboat Cloud sessions: endpoint detection, the device-code login (RFC 8628), whoami, logout and the team a command
 * acts for. Nothing here exits the process or reads the terminal, so tests drive it with an injected `CloudIo`. */
import type { CloudOutput } from "./cloud-output";
import { refusedEnvKey, refusedKey, TEAM_CANCEL_WAYS, teamChoiceFailure, type Failure } from "./failure";
import { isSafeInteger, isString, jsonObject, parseJsonValue, type JsonObject } from "./json";
import {
  formatLoginApproved,
  formatLoginIntro,
  formatLoginWait,
  formatWarning,
  loginDeniedFailure,
  loginExpiredFailure,
  LOGIN_WAIT_CAP_MS,
  LOGIN_WAIT_STEP_MS,
  type LoginLine,
} from "./login-output";
import { addressesTried, fetchMulti, RedirectRefusedError } from "./multi-fetch";
import { requiredSecretsMessage } from "./required-secrets";
import {
  applyMigration,
  forgetToken,
  loginStoreFilePath,
  markChecked,
  readMigrationState,
  requireKeyringIfAsked,
  setDefaultTeam,
  savedProfile,
  savedProfileName,
  saveTeam,
  storedProfileToken,
  storedTeamToken,
  type EndpointKind,
  type MigrationProfile,
  type MigrationState,
  type MigrationTeam,
  type Profile,
  type SaveResult,
  type StoredTeam,
  type TeamInput,
} from "./credentials";
import { KeyringRequiredError, KeyStoreError, secretItemName, type Keychain } from "./keychain";
import { displayKeyName, formatKeyHostname } from "./key-names";
import { formatStep } from "./host-output";
import { formatPlaintextWarning, migrationMoveLine } from "./store-output";
import { painter } from "./style";

export const DEFAULT_API_URL = "https://dash.sproutboat.com";
export const CLI_CLIENT_ID = "sproutboat-cli";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export class CloudError extends Error {
  /** The shared failure shape for this error, when the command should print what, why and next instead of the message. */
  readonly failure?: Failure;

  constructor(message: string, failure?: Failure) {
    super(message);
    this.failure = failure;
  }
}

/** The Cloud refused the key (401): revoked or expired. The caller can print the shared refusedKey failure. */
export class KeyRefusedError extends CloudError {}

/** The endpoint answered with a redirect, which the CLI refuses (multi-fetch.ts). Final: never retried, never skipped by --dry-run. */
export class EndpointRedirectError extends CloudError {}

export type CloudIo = {
  log(line: string): void;
  /** Warnings are written to stderr already formatted, with their amber `!` mark. */
  warn(line: string): void;
  interactive: boolean;
  openUrl(url: string): boolean;
  sleep(ms: number): Promise<void>;
  choose(question: string, choices: string[], ways?: string): Promise<string>;
  /** Ask a yes/no question in a terminal (the default-team offer); absent where nothing asks. */
  confirm?(question: string): Promise<boolean>;
  /** Colour for formatted lines; a terminal without NO_COLOR sets it. */
  color?: boolean;
  /** Update a wait line in place on a terminal instead of writing a new line per interval. */
  redraw?: (line: string) => void;
  clearRedraw?: () => void;
  /** Cloud deploy status lines and detail; absent in callers that only need `log`/`warn`. */
  report?: CloudOutput;
};

function writeLoginLine(io: CloudIo, line: LoginLine): void {
  if (line.stream === "err") io.warn(line.text);
  else io.log(line.text);
}

export function parseBody(text: string): JsonObject | undefined {
  try {
    return jsonObject(parseJsonValue(text));
  } catch {
    return undefined;
  }
}

function errorText(body: JsonObject | undefined, status: number): string {
  const message = body?.error_description ?? body?.error;
  return isString(message) ? message : `HTTP ${status}`;
}

/** What every API call says when no address answered: the same sentence as before, now counting the addresses it tried. */
export function cannotReach(apiUrl: string, cause: unknown): CloudError {
  if (cause instanceof RedirectRefusedError) return new EndpointRedirectError(cause.message);
  const tried = addressesTried(cause);
  if (tried === undefined) return new CloudError(`cannot reach ${apiUrl}; check the address and your network`);
  return new CloudError(
    `cannot reach ${apiUrl} (tried ${tried} address${tried === 1 ? "" : "es"}); check the address and your network`,
  );
}

async function fetchOrExplain(apiUrl: string, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchMulti(url, init);
  } catch (error) {
    throw cannotReach(apiUrl, error);
  }
}

/** What a command says when the endpoint is not a Sproutboat Cloud. */
export function notCloudMessage(apiUrl: string): string {
  return `${apiUrl} is not a Sproutboat Cloud endpoint. This CLI works with Sproutboat Cloud only: self-hosted Community servers are retired and no longer supported. \`sproutboat logout --api-url ${apiUrl}\` forgets a stored login for it`;
}

export class NotCloudError extends CloudError {}

/**
 * Is this a Cloud? The Cloud answers GET /v1/config with its ingress; anything else is not one.
 * Throws a NotCloudError for an endpoint that answers but is not a Cloud, and a CloudError when it cannot be reached at all.
 */
export async function detectKind(apiUrl: string): Promise<EndpointKind> {
  const response = await fetchOrExplain(apiUrl, `${apiUrl}/v1/config`, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new NotCloudError(notCloudMessage(apiUrl));
  const body = parseBody(await response.text());
  if (body !== undefined && "ingress" in body) return "cloud";
  throw new NotCloudError(notCloudMessage(apiUrl));
}

export type DeviceLoginResult = { token: string; keyId: string; keyName: string; slug: string; team: TeamInput };

export type DeviceLoginOptions = {
  apiUrl: string;
  io: CloudIo;
  hostname: string;
  os: string;
  account?: string;
  now?: () => number;
  /** Force the plain-file key store (login --insecure-storage or SPROUTBOAT_INSECURE_STORAGE). */
  insecureStorage?: boolean;
  /** Test seam for the OS keychain (none in production). */
  keychain?: Keychain;
};

export async function deviceLogin(options: DeviceLoginOptions): Promise<DeviceLoginResult> {
  const { apiUrl, io } = options;
  const now = options.now ?? Date.now;
  const style = { color: io.color ?? false };
  const started = await fetchOrExplain(apiUrl, `${apiUrl}/v1/device/code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: CLI_CLIENT_ID, hostname: options.hostname, os: options.os }),
  });
  const startedBody = parseBody(await started.text());
  if (started.status === 429) throw new CloudError("too many login attempts from this network; wait a few minutes");
  const deviceCode = startedBody?.device_code;
  const userCode = startedBody?.user_code;
  const verification = startedBody?.verification_uri_complete ?? startedBody?.verification_uri;
  if (!started.ok || !isString(deviceCode) || !isString(userCode) || !isString(verification))
    throw new CloudError(`could not start the login: ${errorText(startedBody, started.status)}`);
  const expiresIn = isSafeInteger(startedBody?.expires_in) ? startedBody.expires_in : 600;
  let interval = isSafeInteger(startedBody?.interval) && startedBody.interval > 0 ? startedBody.interval : 5;

  const url = new URL(verification);
  if (options.account) url.searchParams.set("team", options.account);
  const link = url.toString();
  const opened = io.interactive && io.openUrl(link);
  for (const line of formatLoginIntro({ link, code: userCode, opened }, style)) writeLoginLine(io, line);

  const startedAt = now();
  const deadline = Math.min(expiresIn * 1000, LOGIN_WAIT_CAP_MS);
  let slept = 0;
  const elapsed = () => Math.max(now() - startedAt, slept);
  const sleepFor = async (ms: number) => {
    await io.sleep(ms);
    slept += ms;
  };
  let nextWaitAt = LOGIN_WAIT_STEP_MS;
  let inPlace = false;
  const clearWait = () => {
    if (!inPlace) return;
    io.clearRedraw?.();
    inPlace = false;
  };
  const writeWait = (elapsedMs: number) => {
    const line = formatLoginWait(elapsedMs, style);
    if (io.redraw) {
      io.redraw(line);
      inPlace = true;
    } else io.log(line);
  };
  const finishWait = (elapsedMs: number) => {
    clearWait();
    io.log(formatLoginWait(elapsedMs, style, { hint: false }));
  };
  writeWait(0);

  let transient = 0;
  let nextPollAt = interval * 1000;
  while (elapsed() < deadline) {
    const target = Math.min(nextPollAt, nextWaitAt, deadline);
    const current = elapsed();
    if (target > current) await sleepFor(target - current);
    while (nextWaitAt <= elapsed() && nextWaitAt < deadline) {
      writeWait(elapsed());
      nextWaitAt += LOGIN_WAIT_STEP_MS;
    }
    if (elapsed() >= deadline && nextPollAt > deadline) break;
    if (elapsed() < nextPollAt) continue;
    let response: Response;
    try {
      response = await fetchMulti(`${apiUrl}/v1/device/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: CLI_CLIENT_ID }),
      });
    } catch (error) {
      if (error instanceof RedirectRefusedError) {
        clearWait();
        throw new EndpointRedirectError(error.message);
      }
      if (++transient > 5) {
        clearWait();
        throw new CloudError(`lost contact with ${apiUrl} while waiting for approval`);
      }
      nextPollAt = elapsed() + interval * 1000;
      continue;
    }
    transient = 0;
    const body = parseBody(await response.text());
    if (response.ok) {
      const result = deviceResult(body);
      clearWait();
      let email: string | undefined;
      try {
        email = (await fetchWhoami(apiUrl, result.token, false)).person?.email;
      } catch (error) {
        if (error instanceof EndpointRedirectError)
          throw new EndpointRedirectError(
            `${error.message}; the key this approval created was not saved, so revoke it in the dashboard`,
          );
        email = undefined;
      }
      writeLoginLine(io, formatLoginApproved({ email, role: result.team.role, slug: result.slug }, style));
      return result;
    }
    const code = body?.error;
    if (response.status === 429 || code === "slow_down") {
      interval += 5;
      nextPollAt = elapsed() + interval * 1000;
      continue;
    }
    if (code === "authorization_pending") {
      nextPollAt = elapsed() + interval * 1000;
      continue;
    }
    if (code === "access_denied") {
      clearWait();
      const failure = loginDeniedFailure();
      throw new CloudError(failure.what, failure);
    }
    if (code === "expired_token") {
      clearWait();
      const failure = loginExpiredFailure();
      throw new CloudError(failure.what, failure);
    }
    clearWait();
    throw new CloudError(`login failed: ${errorText(body, response.status)}`);
  }
  finishWait(Math.min(elapsed(), deadline));
  const expired = loginExpiredFailure();
  throw new CloudError(expired.what, expired);
}

function deviceResult(body: JsonObject | undefined): DeviceLoginResult {
  const organization = jsonObject(body?.organization ?? null);
  const token = body?.access_token;
  const slug = organization?.slug;
  if (!isString(token) || !isString(slug)) throw new CloudError("the login reply did not carry a key and a team");
  const team: TeamInput = {
    token,
    id: isString(organization?.id) ? organization.id : "",
    name: isString(organization?.name) ? organization.name : slug,
    role: isString(body?.role) ? body.role : "",
    keyId: isString(body?.key_id) ? body.key_id : "",
    keyName: isString(body?.key_name) ? body.key_name : "",
  };
  return { token, keyId: team.keyId, keyName: team.keyName, slug, team };
}

export type Whoami = {
  organizationId: string;
  slug: string;
  name: string;
  keyId: string;
  keyName: string;
  permissions: string;
  person?: { name: string; email: string };
};

export function authHeaders(token: string) {
  return { authorization: `Bearer ${token}` };
}

export function explainApiFailure(status: number, text: string, fromEnv: boolean): string {
  const body = parseBody(text);
  const detail = errorText(body, status);
  if (status === 403 && body?.error === "module-upload-disabled")
    return "modules are built by the Cloud; run `sproutboat deploy` without --module";
  if (status === 401)
    return fromEnv
      ? "SPROUTBOAT_API_TOKEN was rejected (invalid, expired or revoked); create a new key in Settings, API keys"
      : "this machine is not logged in, or its key was revoked; run `sproutboat login`";
  if (status === 403) {
    // Keyed on reason, not on `need` alone: a role refusal can arrive without a grant name, and other 403s (quota, ownership) are not role problems. A bare `need` is still a permission refusal.
    if (body?.reason === "forbidden" || isString(body?.need)) {
      const needs = isString(body.need) ? ` (needs ${body.need})` : "";
      return `${detail}${needs}: this key's role cannot do that; ask a team Owner or Admin, or use another team with --account`;
    }
    if (body?.reason === "not-a-member") return `${detail}; use another team with --account`;
    return detail;
  }
  if (status === 413) return `${detail}: too large for the Cloud`;
  // 409 from the Cloud's one rule for secrets.required: the live version's required names are held. Its message is the API's; these are the CLI's words.
  if (status === 409 && body?.reason === "required-secrets-missing" && Array.isArray(body.names))
    return requiredSecretsMessage(body.names.filter(isString));
  if (status === 409 && body?.reason === "secret-required") return detail;
  if (status === 429 && body?.reason === "rate") {
    const seconds = isSafeInteger(body.retry_after) ? ` in ${body.retry_after} s` : " shortly";
    return `too many requests for this team; try again${seconds}`;
  }
  if (status === 429 && body?.reason === "key-rate-limited") {
    const seconds = isSafeInteger(body.retry_after_s) ? ` in ${body.retry_after_s} s` : " in a minute";
    return `this API key is over its request limit; try again${seconds}`;
  }
  if (status === 503 && body?.reason === "audit-unavailable")
    return "the Cloud could not record this request in its audit log, so it was not served; try again shortly";
  return `${detail} (HTTP ${status})`;
}

export async function fetchWhoami(apiUrl: string, token: string, fromEnv: boolean): Promise<Whoami> {
  const response = await fetchOrExplain(apiUrl, `${apiUrl}/v1/whoami`, { headers: authHeaders(token) });
  const text = await response.text();
  if (!response.ok) {
    const message = explainApiFailure(response.status, text, fromEnv);
    throw response.status === 401 ? new KeyRefusedError(message) : new CloudError(message);
  }
  const body = parseBody(text);
  const key = jsonObject(body?.key ?? null);
  const slug = body?.organization_slug;
  if (!isString(slug)) throw new CloudError("this key does not belong to a team (is it an account API key, sbk_...?)");
  const created = jsonObject(body?.created_by ?? null);
  const permissions = jsonObject(key?.permissions ?? null);
  return {
    organizationId: isString(body?.organization) ? body.organization : "",
    slug,
    name: isString(body?.organization_name) ? body.organization_name : slug,
    keyId: isString(key?.id) ? key.id : "",
    keyName: isString(key?.name) ? key.name : "",
    permissions: permissions
      ? Object.entries(permissions)
          .map(([resource, actions]) => `${resource}:${Array.isArray(actions) ? actions.join("/") : ""}`)
          .join(" ")
      : "",
    person: isString(created?.email)
      ? { name: isString(created.name) ? created.name : "", email: created.email }
      : undefined,
  };
}

/** Delete the key on the server. `unreachable` and `already-gone` still allow removing the local copy. */
export async function revokeKey(apiUrl: string, token: string): Promise<"revoked" | "already-gone" | "unreachable"> {
  let response: Response;
  try {
    response = await fetchMulti(`${apiUrl}/v1/keys/self`, { method: "DELETE", headers: authHeaders(token) });
  } catch (error) {
    if (error instanceof RedirectRefusedError) throw new EndpointRedirectError(error.message);
    return "unreachable";
  }
  await response.text();
  if (response.ok) return "revoked";
  if (response.status === 401) return "already-gone";
  throw new CloudError(`the Cloud refused to revoke the key (HTTP ${response.status}); the local login was kept`);
}

/** `logout` forgets the local login even when a redirect stops the revoke; the command then fails and says so. */
async function revokeAndForget<T>(apiUrl: string, token: string | undefined, forget: () => Promise<T>) {
  let server: Awaited<ReturnType<typeof revokeKey>> = "unreachable";
  let refused: EndpointRedirectError | undefined;
  if (token !== undefined) {
    try {
      server = await revokeKey(apiUrl, token);
    } catch (error) {
      if (!(error instanceof EndpointRedirectError)) throw error;
      refused = error;
    }
  }
  const forgotten = await forget();
  if (refused)
    throw new EndpointRedirectError(
      `${refused.message}; the local login was removed, but the key was not revoked on the server: revoke it in the dashboard`,
    );
  return { server, forgotten };
}

export type TokenSource = "SPROUTBOAT_API_TOKEN" | "SPROUTBOAT_TOKEN" | "stored login";

/** The environment key, if any. SPROUTBOAT_API_TOKEN wins; SPROUTBOAT_TOKEN is the older name. */
export function envToken(
  env: Record<string, string | undefined> = process.env,
): { token: string; source: TokenSource } | undefined {
  if (env.SPROUTBOAT_API_TOKEN) return { token: env.SPROUTBOAT_API_TOKEN, source: "SPROUTBOAT_API_TOKEN" };
  if (env.SPROUTBOAT_TOKEN) return { token: env.SPROUTBOAT_TOKEN, source: "SPROUTBOAT_TOKEN" };
  return undefined;
}

export type CloudSession = { apiUrl: string; token: string; source: TokenSource; slug: string; name: string };

export type SessionOptions = {
  apiUrl: string;
  io: CloudIo;
  account?: string;
  env?: Record<string, string | undefined>;
  login: (account?: string) => Promise<StoredLogin>;
};

export type StoredLogin = { slug: string; team: TeamInput; fallback?: boolean; keyPath?: string };

function endpointHost(apiUrl: string): string {
  try {
    return new URL(apiUrl).host;
  } catch {
    return apiUrl;
  }
}

/**
 * The credential and team a Cloud command acts for. The environment key always wins (CI); its team is the key's
 * own. Otherwise the stored teams: the requested one, the only one, or a choice when there are several.
 */
function keyStoreFailure(error: KeyStoreError, slug?: string): CloudError {
  return new CloudError(error.message, {
    what: error.message,
    next: slug === undefined ? "sproutboat login" : `sproutboat login --account ${slug}`,
  });
}

/** SPROUTBOAT_AUTH_USE_KEYRING=true and no keychain: the command stops with the shared failure shape, and nothing falls back to the file. */
async function withKeyringFailure<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof KeyringRequiredError) throw new CloudError(error.message, error.failure);
    throw error;
  }
}

/**
 * Moves an old two-file login store into the keychain and one metadata file, once. Each key is checked with its own Cloud:
 * a refused key is dropped, and a key whose Cloud does not answer moves too, marked unchecked, so no endpoint holds the others back.
 */
export async function ensureLoginStore(
  io: CloudIo,
  options: { insecure?: boolean; keychain?: Keychain } = {},
): Promise<{ migrated: boolean; fallback: boolean }> {
  const state = await readMigrationState();
  if (state === undefined) return { migrated: false, fallback: false };
  const style = { color: io.color ?? false };
  type Check = { state: "ok"; who: Whoami } | { state: "refused" } | { state: "unreachable" };
  const pending = new Map<string, Promise<Check>>();
  // A redirecting endpoint's keys are moved unchecked like a silent one's, and the command then stops with its error.
  let redirect: EndpointRedirectError | undefined;
  const redirectedHosts = new Set<string>();
  const check = (apiUrl: string, token: string): Promise<Check> => {
    const key = `${apiUrl}\n${token}`;
    const existing = pending.get(key);
    if (existing) return existing;
    const run = (async (): Promise<Check> => {
      try {
        return { state: "ok", who: await fetchWhoami(apiUrl, token, false) };
      } catch (error) {
        if (error instanceof KeyRefusedError) return { state: "refused" };
        if (error instanceof EndpointRedirectError) {
          redirect ??= error;
          redirectedHosts.add(endpointHost(apiUrl));
        }
        if (error instanceof CloudError) return { state: "unreachable" };
        throw error;
      }
    })();
    pending.set(key, run);
    return run;
  };
  const checks = new Map<string, Check>();
  const jobs: Promise<void>[] = [];
  for (const profile of state.profiles) {
    for (const team of profile.teams) {
      const key = `${profile.name}\n${team.slug}`;
      jobs.push(check(profile.apiUrl, team.token).then((result) => void checks.set(key, result)));
    }
    if (profile.teamless) {
      const key = `${profile.name}\n`;
      jobs.push(check(profile.apiUrl, profile.teamless.token).then((result) => void checks.set(key, result)));
    }
  }
  await Promise.all(jobs);

  const keptProfiles: MigrationProfile[] = [];
  for (const profile of state.profiles) {
    const teams: MigrationTeam[] = [];
    for (const entry of profile.teams) {
      const result = checks.get(`${profile.name}\n${entry.slug}`);
      if (result?.state === "unreachable") {
        teams.push({ ...entry, team: { ...entry.team, store: "keychain", unchecked: true } });
        continue;
      }
      if (result?.state !== "ok") continue;
      const who = result.who;
      const slug = entry.slug || who.slug;
      teams.push({
        slug,
        token: entry.token,
        team: {
          id: entry.team.id || who.organizationId,
          name: entry.team.name || who.name,
          role: entry.team.role,
          keyId: entry.team.keyId || who.keyId,
          keyName: entry.team.keyName || who.keyName,
          created: entry.team.created,
          store: "keychain",
        },
      });
    }
    let teamless: MigrationProfile["teamless"];
    if (profile.teamless) {
      const result = checks.get(`${profile.name}\n`);
      if (result?.state === "ok") {
        const who = result.who;
        teams.push({
          slug: who.slug,
          token: profile.teamless.token,
          team: {
            id: who.organizationId,
            name: who.name,
            role: "",
            keyId: who.keyId,
            keyName: who.keyName,
            store: "keychain",
          },
        });
      } else if (result?.state === "unreachable" && teams.length === 0) {
        teamless = { ...profile.teamless, unchecked: true };
      }
    }
    if (teams.length > 0 || teamless) {
      keptProfiles.push({
        name: profile.name,
        apiUrl: profile.apiUrl,
        kind: profile.kind,
        team: profile.team,
        teams,
        teamless,
      });
    }
  }
  const activeProfile =
    state.activeProfile !== undefined &&
    (keptProfiles.some((p) => p.name === state.activeProfile) || state.kept[state.activeProfile] !== undefined)
      ? state.activeProfile
      : (keptProfiles[0]?.name ?? Object.keys(state.kept)[0]);
  const keptState: MigrationState = { ...state, activeProfile, profiles: keptProfiles };
  const result = await withKeyringFailure(() =>
    applyMigration(keptState, { insecure: options.insecure, keychain: options.keychain }),
  );
  if (result.fallback)
    for (const line of formatPlaintextWarning(result.keyPath, style)) {
      if (line.stream === "err") io.warn(line.text);
    }
  io.log(painter(style.color)("2")(migrationMoveLine(result.fallback || result.forced ? "file" : "keychain")));
  const storeOf = new Map<string, "keychain" | "file">();
  for (const entry of result.entries) storeOf.set(`${entry.profile}\n${entry.slug ?? ""}`, entry.store);
  const writeStep = (mark: "ok" | "fail", step: string, value: string) => {
    const line = formatStep({ mark, step, value }, { verbosity: "normal", ...style });
    if (mark === "ok") io.log(line);
    else io.warn(line);
  };
  const moved = (store: "keychain" | "file" | undefined) =>
    store === "file" ? "key saved in plain file" : "key moved";
  const silent = new Set<string>();
  const notChecked = (apiUrl: string, store: "keychain" | "file" | undefined) => {
    silent.add(endpointHost(apiUrl));
    return `${moved(store)}, not checked yet`;
  };
  for (const profile of state.profiles) {
    for (const entry of profile.teams) {
      const checkResult = checks.get(`${profile.name}\n${entry.slug}`);
      if (checkResult?.state === "ok") {
        const slug = entry.slug || checkResult.who.slug;
        writeStep("ok", slug, moved(storeOf.get(`${profile.name}\n${slug}`)));
      } else if (checkResult?.state === "unreachable") {
        writeStep("ok", entry.slug, notChecked(profile.apiUrl, storeOf.get(`${profile.name}\n${entry.slug}`)));
      } else {
        writeStep("fail", entry.slug, "key refused by the server, dropped");
        io.warn(`  next: sproutboat login --account ${entry.slug}`);
      }
    }
    if (profile.teamless) {
      const checkResult = checks.get(`${profile.name}\n`);
      if (checkResult?.state === "ok") {
        writeStep("ok", checkResult.who.slug, moved(storeOf.get(`${profile.name}\n${checkResult.who.slug}`)));
      } else if (checkResult?.state === "unreachable") {
        writeStep("ok", profile.name, notChecked(profile.apiUrl, storeOf.get(`${profile.name}\n`)));
      } else {
        writeStep("fail", profile.name, "key refused by the server, dropped");
        io.warn("  next: sproutboat login");
      }
    }
  }
  writeStep("ok", "cleaned", "keys removed from credentials.json and profiles.json");
  for (const host of silent)
    if (!redirectedHosts.has(host))
      io.warn(formatWarning(`${host} did not answer: its keys are checked the first time they are used`, style).text);
  io.warn(`${painter(style.color)("33")("!")} sproutboat versions older than this one no longer see this login`);
  if (redirect)
    throw new EndpointRedirectError(
      `${redirect.message}; the saved keys were moved and are checked the first time they are used`,
    );
  return { migrated: true, fallback: result.fallback };
}

export async function resolveSession(options: SessionOptions): Promise<CloudSession> {
  const { apiUrl, io } = options;
  const env = options.env ?? process.env;
  const requested = options.account ?? (env.SPROUTBOAT_ACCOUNT || undefined);
  const fromEnv = envToken(env);
  if (fromEnv) {
    let who: Whoami;
    try {
      who = await fetchWhoami(apiUrl, fromEnv.token, true);
    } catch (error) {
      if (error instanceof KeyRefusedError)
        throw new KeyRefusedError(error.message, refusedEnvKey(fromEnv.source, endpointHost(apiUrl)));
      throw error;
    }
    if (requested && requested !== who.slug)
      throw new CloudError(
        `${fromEnv.source} belongs to the team "${who.slug}", but the account is "${requested}"; use a key from that team`,
      );
    return { apiUrl, token: fromEnv.token, source: fromEnv.source, slug: who.slug, name: who.name };
  }

  const migration = await ensureLoginStore(io);
  const profile = await savedProfile(apiUrl);
  if (!profile) {
    if (!io.interactive)
      throw new CloudError(
        `not logged in to ${apiUrl}. Run \`sproutboat login\`, or set SPROUTBOAT_API_TOKEN to an account API key (for CI)`,
      );
    io.log(`Not logged in to ${apiUrl}; starting the login.`);
    const done = await options.login(requested);
    // The login saved a key in plain text: say so once (the migration above already did when it saved keys there too).
    if (done.fallback === true && done.keyPath !== undefined && !migration.fallback)
      for (const line of formatPlaintextWarning(done.keyPath, { color: io.color ?? false })) io.warn(line.text);
    return { apiUrl, token: done.team.token, source: "stored login", slug: done.slug, name: done.team.name };
  }

  const stored = await teamsOf(apiUrl, profile);
  const slugs = Object.keys(stored);
  let slug: string;
  if (requested) {
    if (!stored[requested])
      throw new CloudError(
        `not logged in to the team "${requested}" on ${apiUrl}; run \`sproutboat login --account ${requested}\``,
      );
    slug = requested;
  } else if (slugs.length === 1) slug = slugs[0]!;
  else if (profile.team !== undefined && stored[profile.team]) slug = profile.team;
  else if (io.interactive) {
    slug = await io.choose("Which team should this deploy go to?", slugs, TEAM_CANCEL_WAYS);
    if (io.confirm && (await io.confirm(`use ${slug} as the default team on this machine?`))) {
      const profileName = await savedProfileName(apiUrl);
      if (profileName !== undefined && (await setDefaultTeam(profileName, slug)) === "ok") {
        const color = io.color ?? false;
        io.log(
          formatStep({ mark: "ok", step: "saved", value: `default team ${slug}` }, { verbosity: "normal", color }),
        );
        const other = slugs.find((entry) => entry !== slug);
        io.log(painter(color)("2")(`  change it later with: sproutboat profile team ${other ?? slug}`));
      }
    }
  } else {
    const failure = teamChoiceFailure(slugs);
    throw new CloudError(
      `${failure.what}; choose one with --account <team>, account in sproutboat.settings.jsonc or SPROUTBOAT_ACCOUNT`,
      failure,
    );
  }
  const team = stored[slug]!;
  let token = team.token;
  if (token === undefined) {
    try {
      token = await storedTeamToken(apiUrl, slug);
    } catch (error) {
      if (error instanceof KeyStoreError) throw keyStoreFailure(error, slug);
      throw error;
    }
  }
  if (token === undefined) throw keyStoreFailure(new KeyStoreError("the saved key is missing"), slug);
  if (team.unchecked === true) await checkMovedKey(apiUrl, slug, token);
  return { apiUrl, token, source: "stored login", slug, name: team.name || slug };
}

/** The first use of a key moved while its Cloud did not answer: a refusal stops here, an answer clears the mark. */
async function checkMovedKey(apiUrl: string, slug: string, token: string): Promise<void> {
  try {
    await fetchWhoami(apiUrl, token, false);
  } catch (error) {
    if (error instanceof KeyRefusedError)
      throw new KeyRefusedError(error.message, refusedKey(slug, endpointHost(apiUrl)));
    throw error;
  }
  await markChecked(apiUrl, [slug]);
}

/** A profile written by `login --token` before the team was known has no teams: ask the Cloud which one it is. */
async function teamsOf(apiUrl: string, profile: Profile): Promise<Record<string, StoredTeam>> {
  if (Object.keys(profile.teams).length > 0) return profile.teams;
  let token: string | undefined;
  try {
    token = await storedProfileToken(apiUrl);
  } catch (error) {
    if (error instanceof KeyStoreError) throw keyStoreFailure(error);
    throw error;
  }
  if (token === undefined) throw new CloudError(`not logged in to ${apiUrl}. Run \`sproutboat login\``);
  let who: Whoami;
  try {
    who = await fetchWhoami(apiUrl, token, false);
  } catch (error) {
    if (error instanceof KeyRefusedError)
      throw new KeyRefusedError(error.message, {
        what: `the stored key was refused by ${endpointHost(apiUrl)}`,
        why: "it was revoked or has expired",
        next: "sproutboat login",
      });
    throw error;
  }
  if (profile.unchecked === true) await markChecked(apiUrl);
  return {
    [who.slug]: {
      token,
      id: who.organizationId,
      name: who.name,
      role: "",
      keyId: who.keyId,
      keyName: who.keyName,
    },
  };
}

export async function loginAndStore(
  options: DeviceLoginOptions,
): Promise<StoredLogin & SaveResult & { keyName: string }> {
  await withKeyringFailure(() =>
    requireKeyringIfAsked({ insecure: options.insecureStorage, keychain: options.keychain }),
  );
  const result = await deviceLogin({ ...options, hostname: formatKeyHostname(options.hostname) });
  if (options.account && options.account !== result.slug)
    options.io.warn(
      formatWarning(`you asked for the team ${options.account} but approved ${result.slug}`, {
        color: options.io.color ?? false,
      }).text,
    );
  let previous: string | undefined;
  try {
    previous = await storedTeamToken(options.apiUrl, result.slug);
  } catch {
    previous = undefined;
  }
  const saved = await withKeyringFailure(() =>
    saveTeam(options.apiUrl, result.slug, result.team, {
      insecure: options.insecureStorage,
      keychain: options.keychain,
    }),
  );
  if (previous !== undefined && previous !== result.token) {
    try {
      if ((await revokeKey(options.apiUrl, previous)) === "unreachable")
        options.io.warn(
          formatWarning("the key this login replaces could not be revoked on the server", {
            color: options.io.color ?? false,
          }).text,
        );
    } catch (error) {
      if (error instanceof EndpointRedirectError)
        throw new EndpointRedirectError(
          `${error.message}; the new login is saved, but the key it replaces was not revoked, so revoke it in the dashboard`,
        );
      options.io.warn(
        formatWarning("the key this login replaces could not be revoked on the server", {
          color: options.io.color ?? false,
        }).text,
      );
    }
  }
  return { slug: result.slug, team: result.team, ...saved, keyName: result.keyName };
}

export async function storeGivenKey(
  apiUrl: string,
  token: string,
  options: { insecure?: boolean; keychain?: Keychain } = {},
): Promise<StoredLogin & SaveResult> {
  await withKeyringFailure(() => requireKeyringIfAsked(options));
  const who = await fetchWhoami(apiUrl, token, false);
  const team: TeamInput = {
    token,
    id: who.organizationId,
    name: who.name,
    role: "",
    keyId: who.keyId,
    keyName: who.keyName,
  };
  const saved = await withKeyringFailure(() =>
    saveTeam(apiUrl, who.slug, team, { insecure: options.insecure, keychain: options.keychain }),
  );
  return { slug: who.slug, team, ...saved };
}

export type LogoutOutcome =
  | { kind: "none" }
  | {
      kind: "done";
      slug: string;
      keyName: string;
      server: "revoked" | "already-gone" | "unreachable";
      remaining: string[];
      store: "keychain" | "file";
      item: string;
      keyPath: string;
    };

export async function cloudLogout(apiUrl: string, account?: string): Promise<LogoutOutcome> {
  const profile = await savedProfile(apiUrl);
  if (!profile) return { kind: "none" };
  const slug = account ?? profile.team ?? Object.keys(profile.teams)[0];
  const team = slug === undefined ? undefined : profile.teams[slug];
  if (slug === undefined || !team) {
    if (account !== undefined || Object.keys(profile.teams).length > 0) return { kind: "none" };
    // A key stored without a team: revoke it and drop the endpoint.
    let token: string | undefined;
    try {
      token = await storedProfileToken(apiUrl);
    } catch {
      token = undefined;
    }
    const store = profile.store ?? "keychain";
    const item = secretItemName(apiUrl);
    const { server } = await revokeAndForget(apiUrl, token, () => forgetToken(apiUrl));
    return {
      kind: "done",
      slug: "(unknown team)",
      keyName: "",
      server,
      remaining: [],
      store,
      item,
      keyPath: loginStoreFilePath(),
    };
  }
  let token: string | undefined;
  try {
    token = await storedTeamToken(apiUrl, slug);
  } catch {
    token = undefined;
  }
  const { server, forgotten: result } = await revokeAndForget(apiUrl, token, () => forgetToken(apiUrl, slug));
  return {
    kind: "done",
    slug,
    keyName: displayKeyName(team.keyName, team.keyId),
    server,
    remaining: result.remaining,
    store: team.store ?? profile.store ?? "keychain",
    item: secretItemName(apiUrl, slug),
    keyPath: loginStoreFilePath(),
  };
}
