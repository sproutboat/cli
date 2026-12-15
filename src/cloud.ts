/** Sproutboat Cloud sessions: endpoint detection, the device-code login (RFC 8628), whoami, logout and the team a command
 * acts for. Nothing here exits the process or reads the terminal, so tests drive it with an injected `CloudIo`. */
import type { CloudOutput } from "./cloud-output";
import { refusedEnvKey, TEAM_CANCEL_WAYS, teamChoiceFailure, type Failure } from "./failure";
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
import { addressesTried, fetchMulti } from "./multi-fetch";
import { requiredSecretsMessage } from "./required-secrets";
import {
  forgetToken,
  saveTeam,
  savedProfile,
  type EndpointKind,
  type Profile,
  type SaveResult,
  type StoredTeam,
} from "./credentials";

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

export type CloudIo = {
  log(line: string): void;
  /** Warnings are written to stderr already formatted, with their amber `!` mark. */
  warn(line: string): void;
  interactive: boolean;
  openUrl(url: string): boolean;
  sleep(ms: number): Promise<void>;
  choose(question: string, choices: string[], ways?: string): Promise<string>;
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

export type DeviceLoginResult = { token: string; keyId: string; keyName: string; slug: string; team: StoredTeam };

export type DeviceLoginOptions = {
  apiUrl: string;
  io: CloudIo;
  hostname: string;
  os: string;
  account?: string;
  now?: () => number;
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
    } catch {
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
      } catch {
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
  const team: StoredTeam = {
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
  } catch {
    return "unreachable";
  }
  await response.text();
  if (response.ok) return "revoked";
  if (response.status === 401) return "already-gone";
  throw new CloudError(`the Cloud refused to revoke the key (HTTP ${response.status}); the local login was kept`);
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

export type StoredLogin = { slug: string; team: StoredTeam };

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

  const profile = await savedProfile(apiUrl);
  if (!profile) {
    if (!io.interactive)
      throw new CloudError(
        `not logged in to ${apiUrl}. Run \`sproutboat login\`, or set SPROUTBOAT_API_TOKEN to an account API key (for CI)`,
      );
    io.log(`Not logged in to ${apiUrl}; starting the login.`);
    const done = await options.login(requested);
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
  else if (io.interactive) slug = await io.choose("Which team should this deploy go to?", slugs, TEAM_CANCEL_WAYS);
  else {
    const failure = teamChoiceFailure(slugs);
    throw new CloudError(
      `${failure.what}; choose one with --account <team>, account in sproutboat.settings.jsonc or SPROUTBOAT_ACCOUNT`,
      failure,
    );
  }
  const team = stored[slug]!;
  return { apiUrl, token: team.token, source: "stored login", slug, name: team.name || slug };
}

/** A profile written by `login --token` before the team was known has no teams: ask the Cloud which one it is. */
async function teamsOf(apiUrl: string, profile: Profile): Promise<Record<string, StoredTeam>> {
  if (Object.keys(profile.teams).length > 0) return profile.teams;
  let who: Whoami;
  try {
    who = await fetchWhoami(apiUrl, profile.token, false);
  } catch (error) {
    if (error instanceof KeyRefusedError)
      throw new KeyRefusedError(error.message, {
        what: `the stored key was refused by ${endpointHost(apiUrl)}`,
        why: "it was revoked or has expired",
        next: "sproutboat login",
      });
    throw error;
  }
  return {
    [who.slug]: {
      token: profile.token,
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
  const result = await deviceLogin(options);
  if (options.account && options.account !== result.slug)
    options.io.warn(
      formatWarning(`you asked for the team ${options.account} but approved ${result.slug}`, {
        color: options.io.color ?? false,
      }).text,
    );
  const saved = await saveTeam(options.apiUrl, result.slug, result.team);
  return { slug: result.slug, team: result.team, ...saved, keyName: result.keyName };
}

export async function storeGivenKey(apiUrl: string, token: string): Promise<StoredLogin> {
  const who = await fetchWhoami(apiUrl, token, false);
  const team: StoredTeam = {
    token,
    id: who.organizationId,
    name: who.name,
    role: "",
    keyId: who.keyId,
    keyName: who.keyName,
  };
  await saveTeam(apiUrl, who.slug, team);
  return { slug: who.slug, team };
}

export type LogoutOutcome =
  | { kind: "none" }
  | {
      kind: "done";
      slug: string;
      keyName: string;
      server: "revoked" | "already-gone" | "unreachable";
      remaining: string[];
    };

export async function cloudLogout(apiUrl: string, account?: string): Promise<LogoutOutcome> {
  const profile = await savedProfile(apiUrl);
  if (!profile) return { kind: "none" };
  const slug = account ?? profile.team ?? Object.keys(profile.teams)[0];
  const team = slug === undefined ? undefined : profile.teams[slug];
  if (slug === undefined || !team) {
    if (account !== undefined || Object.keys(profile.teams).length > 0) return { kind: "none" };
    // A key stored without a team: revoke it and drop the endpoint.
    const server = await revokeKey(apiUrl, profile.token);
    await forgetToken(apiUrl);
    return { kind: "done", slug: "(unknown team)", keyName: "", server, remaining: [] };
  }
  const server = await revokeKey(apiUrl, team.token);
  const result = await forgetToken(apiUrl, slug);
  return { kind: "done", slug, keyName: team.keyName, server, remaining: result.remaining };
}
