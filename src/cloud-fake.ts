/** An in-process stand-in for the Sproutboat Cloud API, exactly the routes the CLI calls. Used by tests only. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { parseBody } from "./cloud";
import { isSafeInteger, isString, jsonObject, type JsonObject, type JsonValue } from "./json";
import { splitSql } from "./sql-split";

export const FAKE_KEY = "sbk_fakekey0123456789";

export type FakeKeyIdentity = { slug: string; name: string; keyName?: string };

/** Better Auth's error for a key name over `maximumNameLength` (32 by default, which the real Cloud keeps). */
export const KEY_NAME_ERROR = "The name length is either too large or too small.";
const KEY_NAME_LIMIT = 32;

/** The real Cloud's `plain(hostname, 64, "unknown device")` (sproutboat-cloud src/device.ts). */
function cloudHostname(value: JsonValue | undefined): string {
  const text = isString(value)
    ? value
        .replace(/\p{Cc}/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 64)
    : "";
  return text || "unknown device";
}

export type FakeOptions = {
  tokenReplies?: { status: number; body: JsonObject }[];
  /** Extra team keys for whoami: bearer token -> the team and key name it stands for. FAKE_KEY stays acme. */
  keys?: Record<string, FakeKeyIdentity>;
  role?: string;
  applyStates?: string[];
  existingAssetsRef?: string;
  /** Hosts the app already routes (an operator added them): the app exists with these in its spec. */
  existingHosts?: string[];
  /** A Cloud that predates `hosts_patch`: a spec carrying it is a 400 naming the key, as the real one answered. */
  legacyHosts?: boolean;
  appExists?: boolean;
  /** A deleted app of this name left storage: a deploy of the new app answers with the Cloud's `reused-name-storage` warning (sproutboat-cloud leftover-storage.ts). */
  leftoverStorage?: boolean;
  /** The secret names the app declares. A secret written under another name answers with a `secret-not-declared` warning, as the real Cloud does; unset, every name counts as declared. */
  declaredSecrets?: string[];
  /** Fail every authenticated call with this status. */
  failWith?: { status: number; body: JsonObject };
  /** A team key: PUT /v1/modules/<sha> is refused (403 module-upload-disabled), as on the real Cloud. */
  teamKey?: boolean;
  /** The team's other Cloud apps, by project name, for GET /v1/apps and service binding callees. Ids are `<project>_<owner suffix>`. */
  otherApps?: string[];
  /** Permissions the key lacks: `secret:write`, `secret:list`, `data:read` and `data:write` answer 403. */
  denyPermissions?: string[];
  /** Secrets the app already holds (the app must exist). */
  existingSecrets?: Record<string, string>;
  /**
   * The Cloud's secrets.required rule (sproutboat-cloud apps.ts requiredSecretsRefusal): the list the live version requires; a deploy that would leave one
   * unset is 409 required-secrets-missing, a delete of one is 409 secret-required. `legacyRequiredSecrets`: a Cloud that predates it (a spec carrying the key is a 400).
   */
  requiredSecrets?: string[];
  legacyRequiredSecrets?: boolean;
  /** D1 databases the app's host holds (binding names): POST /v1/apps/<p>/d1/<BINDING>/query runs on a real SQLite. */
  d1?: string[];
  /** Every data route (D1 query, R2 object) answers this instead of working: the status, the JSON body, extra headers. */
  dataFailure?: { status: number; body?: JsonObject; headers?: Record<string, string> };
  /** R2 buckets the app's host holds (binding names): /v1/apps/<p>/r2/<BUCKET>/objects/<key> stores objects in memory. */
  r2?: string[];
  build?: FakeBuildOptions;
  /**
   * The certificate state GET /v1/apps/<project> reports for the app's platform route, one answer per read (the last repeats). Without it the
   * routes carry no certificate state, as on a Cloud that predates it.
   */
  certStates?: ("pending" | "ready" | "failed")[];
  /** The team is at its app limit: GET /v1/limits says a new app would be refused (the message), and a build for a new app is 403 at submit. */
  appLimitMessage?: string;
  /** DELETE /v1/apps/<project>: 403 (the key lacks the permission). */
  denyDelete?: boolean;
  /** The team's custom-domain claims (/v1/domains): `published` hosts show their TXT record (verify passes), `heldByOther`
   * hosts another team verified (verify is 409), `claims` already exist. */
  domains?: {
    published?: string[];
    heldByOther?: string[];
    claims?: { host: string; state: "pending" | "verified" | "lost"; routes?: string[] }[];
  };
};

export type FakeBuildOptions = {
  /**
   * ready: 202 queued, then built. cached: 200 ready at once. failed / memory-cap: built and failed. hang: queued and
   * never finishes (until cancelled). disabled / no-builder: 503. queue-full: 429.
   */
  mode?:
    | "ready"
    | "cached"
    | "failed"
    | "memory-cap"
    | "hang"
    | "disabled"
    | "no-builder"
    | "queue-full"
    | "bundle-closed"
    | "no-bundle-builder";
  logs?: string[];
  /** Send what a Cloud with build steps sends: a `steps` frame and every log frame with its `parts` (each line with its step). */
  steps?: boolean;
  position?: number | null;
  waiting?: string;
  wallMs?: number;
  peakMemoryBytes?: number | null;
  dropAfterLogs?: number;
  noEvents?: boolean;
  errorMessage?: string;
};

const MiB = 1048576;
export const FAKE_OWNER_SUFFIX = "0123456789ab";
export const fakeAppId = (project: string) => `${project}_${FAKE_OWNER_SUFFIX}`;

/** The Cloud's record rules for bindings, crons and queue consumers (sproutboat-cloud src/record.ts), as the first error or null. */
function invalidRecordReason(sent: JsonObject): string | null {
  const resourceId = /^[a-z0-9][a-z0-9_-]{0,63}$/;
  const kinds = ["kv", "d1", "r2", "queue", "do", "ae", "ratelimit", "assets", "secret", "service"];
  const bindings = Array.isArray(sent.bindings) ? sent.bindings : [];
  if (bindings.length > 64) return "bindings must be an array of at most 64 entries";
  const names = new Set<string>();
  for (const [i, entry] of bindings.entries()) {
    const b = jsonObject(entry);
    if (!b) return `bindings[${i}] must be an object`;
    if (!isString(b.name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.name)) return `invalid bindings[${i}].name`;
    if (names.has(b.name)) return "duplicate binding name";
    names.add(b.name);
    if (!isString(b.kind) || !kinds.includes(b.kind)) return "unknown binding kind";
    if (b.resource_id === null) {
      if (["kv", "d1", "r2", "queue"].includes(b.kind)) return `${b.kind} binding needs a resource_id`;
    } else if (!isString(b.resource_id) || !resourceId.test(b.resource_id)) return `invalid bindings[${i}].resource_id`;
    if (!jsonObject(b.config ?? null)) return "config must be an object";
  }
  const crons = sent.crons ?? [];
  if (!Array.isArray(crons) || crons.length > 16) return "crons must be an array of at most 16 entries";
  for (const c of crons)
    if (
      !isString(c) ||
      c.length > 128 ||
      !/^[0-9A-Za-z*,/ -]+$/.test(c) ||
      c.split(" ").length !== 5 ||
      c.split(" ").some((f) => f === "")
    )
      return "invalid cron expression";
  const consumers = sent.queue_consumers ?? [];
  if (!Array.isArray(consumers) || consumers.length > 16)
    return "queue_consumers must be an array of at most 16 entries";
  const within = (v: JsonValue | undefined, lo: number, hi: number) => isSafeInteger(v) && v >= lo && v <= hi;
  for (const entry of consumers) {
    const q = jsonObject(entry);
    if (!q || !isString(q.queue) || !resourceId.test(q.queue)) return "invalid queue_consumers.queue";
    if (
      !within(q.max_batch_size, 1, 100) ||
      !within(q.max_batch_timeout_ms, 0, 60000) ||
      !within(q.max_retries, 0, 100)
    )
      return "queue consumer settings out of range";
    if (q.dead_letter_queue !== null && (!isString(q.dead_letter_queue) || !resourceId.test(q.dead_letter_queue)))
      return "invalid queue_consumers.dead_letter_queue";
  }
  return null;
}

function undeclaredWarnings(declared: string[] | undefined, names: string[]) {
  if (declared === undefined) return [];
  return names
    .filter((name) => !declared.includes(name))
    .map((name) => ({
      code: "secret-not-declared",
      name,
      message: `${name} is stored, but the running version does not bind it yet, so the Worker's env does not carry it`,
      fix: `run \`sproutboat deploy\`: it binds every stored secret, so "${name}" need not be listed under "secrets" in the config`,
    }));
}

export function startFakeCloud(options: FakeOptions = {}) {
  const calls: { method: string; path: string; body: string; auth: string | null }[] = [];
  const modules = new Set<string>();
  const blobs = new Set<string>();
  const manifests = new Set<string>();
  const replies = [...(options.tokenReplies ?? [])];
  let tokenPolls = 0;
  let deviceHostname = "unknown device";
  const mintedKeyNames: string[] = [];
  let revoked = false;
  let appExists = options.appExists ?? false;
  const reusedWarning = () =>
    options.leftoverStorage && !appExists
      ? {
          warnings: [
            {
              code: "reused-name-storage",
              message:
                "This app reattaches the storage left by a deleted app of the same name (KV, D1, R2, queues, Durable Objects). To start empty, deploy under a new name.",
            },
          ],
        }
      : {};
  let generation = 0;
  let lastProject = "hello";
  let applies = [...(options.applyStates ?? ["applied"])];
  const certStates = [...(options.certStates ?? [])];
  const refuseNewApp = () =>
    options.appLimitMessage === undefined
      ? null
      : Response.json({ error: options.appLimitMessage, reason: "quota-apps", limit: 5, used: 5 }, { status: 403 });
  let spec: JsonObject = {};
  const secretStore = new Map<string, string>(Object.entries(options.existingSecrets ?? {}));
  let liveRequired = [...(options.requiredSecrets ?? [])];
  /** The deploy rule: what the spec requires is held, or arrives with it (`arriving`: a bundle's secret_text values, a PUT's secrets_patch). */
  const checkRequired = (sent: JsonObject, arriving: string[]): Response | null => {
    if (sent.required_secrets === undefined) return null;
    if (options.legacyRequiredSecrets)
      return Response.json(
        { error: "unknown key required_secrets", reason: "invalid", path: "required_secrets" },
        { status: 400 },
      );
    const list = Array.isArray(sent.required_secrets) ? sent.required_secrets.filter(isString) : [];
    const names = list.filter((name) => !secretStore.has(name) && !arriving.includes(name));
    if (names.length === 0) return null;
    return Response.json(
      {
        error: `The following required secrets have not been set: ${names.join(", ")}`,
        reason: "required-secrets-missing",
        names,
      },
      { status: 409 },
    );
  };
  /** The delete rule: a name the live version requires cannot go. */
  const refuseRequiredDelete = (names: string[]): Response | null => {
    const held = names.filter((name) => liveRequired.includes(name));
    return held.length === 0
      ? null
      : Response.json(
          {
            error: `${held.join(", ")} is listed under secrets.required by the live version`,
            reason: "secret-required",
            names: held,
          },
          { status: 409 },
        );
  };
  const written: JsonObject[] = [];
  const patches: JsonObject[] = [];
  const denied = new Set(options.denyPermissions ?? []);
  const claims = new Map<string, { host: string; state: "pending" | "verified" | "lost"; routes: string[] }>(
    (options.domains?.claims ?? []).map((c) => [c.host, { host: c.host, state: c.state, routes: c.routes ?? [] }]),
  );
  const dataFailureReply = (failure: NonNullable<FakeOptions["dataFailure"]>) =>
    Response.json(failure.body ?? {}, { status: failure.status, headers: failure.headers });
  const dataDenied = (need: string) =>
    Response.json({ error: "forbidden", reason: "forbidden", need }, { status: 403 });
  const permissionDenied = (need: string) => Response.json({ error: "forbidden", need }, { status: 403 });
  /** The Cloud's rules for `hosts` and `hosts_patch` (apps.ts normalizeSpec), as an error reply or null. */
  const checkHosts = (sent: JsonObject): Response | null => {
    const refuse = (error: string, path: string) => Response.json({ error, reason: "invalid", path }, { status: 400 });
    if (sent.hosts_patch === undefined) return null;
    if (options.legacyHosts) return refuse("unknown key hosts_patch", "hosts_patch");
    if (sent.hosts !== undefined) return refuse("hosts and hosts_patch are mutually exclusive", "hosts_patch");
    for (const part of ["add", "remove"] as const) {
      const list = jsonObject(sent.hosts_patch)?.[part];
      for (const [i, host] of (Array.isArray(list) ? list : []).entries())
        if (!isString(host) || !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(\/.*)?$/.test(host))
          return refuse(
            `hosts_patch.${part}[${i}]: ${JSON.stringify(host)} is not a valid route`,
            `hosts_patch.${part}[${i}]`,
          );
    }
    return null;
  };
  /** The Cloud's spec rules for service bindings and secrets, then the merge. Returns an error reply or null. */
  const checkAndStore = (sent: JsonObject, project: string): Response | null => {
    const refusedHosts = checkHosts(sent);
    if (refusedHosts) return refusedHosts;
    const patch = jsonObject(sent.secrets_patch ?? null);
    const refusedRequired = checkRequired(sent, Object.keys(jsonObject(patch?.set ?? null) ?? {}));
    if (refusedRequired) return refusedRequired;
    if (sent.secrets !== undefined && patch)
      return Response.json({ error: "secrets and secrets_patch are exclusive" }, { status: 400 });
    if ((patch || sent.secrets !== undefined) && denied.has("secret:write")) return permissionDenied("secret:write");
    const bindings = Array.isArray(sent.bindings) ? sent.bindings.map((b) => jsonObject(b)) : [];
    const services = jsonObject(sent.services ?? null) ?? {};
    const invalidRecord = invalidRecordReason(sent);
    if (invalidRecord) return Response.json({ error: invalidRecord, reason: "invalid" }, { status: 400 });
    for (const b of bindings)
      if (b?.kind === "service" && !(String(b.name) in services))
        return Response.json({ error: `service binding ${String(b.name)} has no services entry` }, { status: 400 });
    for (const [name, callee] of Object.entries(services)) {
      if (!bindings.some((b) => b?.name === name && b.kind === "service"))
        return Response.json({ error: `${name} is not a service binding` }, { status: 400 });
      if (!String(callee).endsWith(`_${FAKE_OWNER_SUFFIX}`))
        return Response.json({ error: "callee belongs to another owner" }, { status: 400 });
      if (callee === fakeAppId(project)) return Response.json({ error: "an app cannot bind itself" }, { status: 400 });
    }
    written.push({ ...sent });
    if (sent.secrets === null) secretStore.clear();
    else if (jsonObject(sent.secrets ?? null)) {
      secretStore.clear();
      for (const [k, v] of Object.entries(jsonObject(sent.secrets)!)) secretStore.set(k, String(v));
    }
    if (patch) {
      for (const [k, v] of Object.entries(jsonObject(patch.set ?? null) ?? {})) secretStore.set(k, String(v));
      for (const k of Array.isArray(patch.delete) ? patch.delete : []) secretStore.delete(String(k));
    }
    return null;
  };
  const stored = (sent: JsonObject): JsonObject => {
    const { secrets: _a, secrets_patch: _b, hosts_patch: patch, ...rest } = sent;
    const edit = jsonObject(patch ?? null);
    if (!edit) return rest;
    // hosts_patch merges into the live routes (an app that does not exist yet starts with none): removals first, then additions.
    const live = Array.isArray(spec.hosts) ? spec.hosts.filter(isString) : [];
    const drop = new Set(Array.isArray(edit.remove) ? edit.remove : []);
    const hosts = live.filter((host) => !drop.has(host));
    for (const host of Array.isArray(edit.add) ? edit.add : [])
      if (isString(host) && !hosts.includes(host)) hosts.push(host);
    return { ...rest, hosts };
  };
  if (options.existingAssetsRef) spec.assets_manifest_ref = options.existingAssetsRef;
  if (options.existingHosts) {
    spec.hosts = options.existingHosts;
    appExists = true;
  }

  const databases = new Map<string, Database>((options.d1 ?? []).map((name) => [name, new Database(":memory:")]));
  const d1Requests: JsonObject[] = [];
  const buckets = new Set(options.r2 ?? []);
  const objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; headers: Record<string, string>; etag: string }>();
  const putRequests: { key: string; headers: Record<string, string> }[] = [];
  const sources = new Map<string, Uint8Array>();
  const buildRequests: JsonObject[] = [];
  const eventRequests: string[] = [];
  const cancels: string[] = [];
  const builds = new Map<string, FakeBuild>();
  const buildOptions = options.build ?? {};
  let buildCount = 0;
  let dropped = false;
  const mode = buildOptions.mode ?? "ready";
  const logs = buildOptions.logs ?? ["porffor: compiled in 1.0 s\n", "Compiled in 4.1 s\n"];

  type FakeBuild = {
    id: string;
    body: JsonObject;
    state: string;
    cached: boolean;
    error: JsonObject | null;
    generation: number | null;
    polls: number;
  };
  const stats = (): JsonObject => ({
    driver: "fake",
    wall_ms: buildOptions.wallMs ?? 4100,
    cpu_ms: 3900,
    peak_memory_bytes:
      buildOptions.peakMemoryBytes === undefined
        ? (mode === "memory-cap" ? 1200 : 742) * MiB
        : buildOptions.peakMemoryBytes,
    module_bytes: 1000,
  });
  const view = (b: FakeBuild): JsonObject => ({
    id: b.id,
    project: "hello",
    state: b.state,
    cached: b.cached,
    waiting: b.state === "queued" ? (buildOptions.waiting ?? null) : null,
    position: b.state === "queued" ? (buildOptions.position === undefined ? 1 : buildOptions.position) : null,
    error: b.error,
    module_sha256: b.state === "ready" ? "f".repeat(64) : null,
    record_generation: b.generation,
    hosts:
      jsonObject(b.body.spec ?? null)?.hosts ??
      jsonObject(jsonObject(b.body.spec ?? null)?.hosts_patch ?? null)?.add ??
      [],
    input_hash: "1".repeat(64),
    queued_at: `2026-11-11T10:00:0${b.id.slice(-1)}.000Z`,
    finished_at:
      b.state === "ready" || b.state === "failed" || b.state === "canceled"
        ? `2026-11-11T10:00:1${b.id.slice(-1)}.000Z`
        : null,
    stats: (b.state === "ready" && !b.cached) || b.state === "failed" ? stats() : null,
  });
  /** The Cloud writes the app when a build is ready: a new record generation. */
  const finish = (b: FakeBuild) => {
    if (b.state !== "queued" && b.state !== "building") return;
    if (mode === "failed" || mode === "memory-cap") {
      b.state = "failed";
      b.error = {
        code: mode === "memory-cap" ? "memory-cap" : "compile-failed",
        message:
          buildOptions.errorMessage ??
          (mode === "memory-cap" ? "porffor stopped: ran out of memory" : "porffor: unsupported syntax at index.js:3"),
      };
      return;
    }
    b.state = "ready";
    const sent = { ...jsonObject(b.body.spec ?? null) };
    // A bundle's service bindings and secret values come from its metadata (the Cloud resolves the first inside the team and seals the second).
    const metadata = jsonObject(jsonObject(b.body.bundle ?? null)?.metadata ?? null);
    const metaBindings = Array.isArray(metadata?.bindings) ? metadata.bindings.map((x) => jsonObject(x)) : [];
    if (b.body.kind === "bundle") {
      const services = metaBindings.filter((x) => x?.type === "service");
      if (services.length > 0) {
        sent.bindings = services.map((x) => ({
          name: String(x?.name),
          kind: "service",
          resource_id: null,
          config: {},
        }));
        sent.services = Object.fromEntries(services.map((x) => [String(x?.name), fakeAppId(String(x?.service))]));
      }
      for (const x of metaBindings)
        if (x?.type === "secret_text" && isString(x.text)) secretStore.set(String(x.name), x.text);
    }
    const refused = checkAndStore(sent, String(jsonObject(b.body.build ?? null)?.name ?? ""));
    if (refused) {
      b.state = "failed";
      b.error = { code: "spec-refused", message: "the Cloud refused the app spec" };
      return;
    }
    spec = { ...stored(sent), module: { sha256: "f".repeat(64) } };
    liveRequired = Array.isArray(sent.required_secrets) ? sent.required_secrets.filter(isString) : [];
    appExists = true;
    generation++;
    b.generation = generation;
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const raw = new Uint8Array(await request.arrayBuffer());
      const body = new TextDecoder().decode(raw);
      const path = url.pathname;
      calls.push({
        method: request.method,
        path,
        body:
          path.startsWith("/v1/modules/") ||
          path.startsWith("/v1/assets/blobs/") ||
          (path.startsWith("/v1/sources/") && request.method === "PUT")
            ? ""
            : body,
        auth: request.headers.get("authorization"),
      });
      if (path === "/v1/config") return Response.json({ ingress: "public", github: false, public_url: null });
      if (path === "/v1/device/code") {
        deviceHostname = cloudHostname(parseBody(body)?.hostname);
        return Response.json({
          device_code: "dc-secret",
          user_code: "ABCD-EFGH",
          verification_uri: `${url.origin}/device`,
          verification_uri_complete: `${url.origin}/device?code=ABCD-EFGH`,
          expires_in: 600,
          interval: 5,
        });
      }
      if (path === "/v1/device/token") {
        tokenPolls++;
        const next = replies.length > 1 ? replies.shift()! : replies[0];
        if (next && next.status !== 200) return Response.json(next.body, { status: next.status });
        // The real Cloud mints the key as `CLI on <hostname>` and Better Auth checks `name.length` before anything is stored.
        const keyName = `CLI on ${deviceHostname}`;
        if (keyName.length > KEY_NAME_LIMIT)
          return Response.json({ error: KEY_NAME_ERROR, code: "INVALID_NAME_LENGTH" }, { status: 400 });
        mintedKeyNames.push(keyName);
        if (next) return Response.json(next.body, { status: next.status });
        return Response.json({
          access_token: FAKE_KEY,
          token_type: "Bearer",
          key_id: "key_7f2a",
          key_name: keyName,
          organization: { id: "org_1", slug: "acme", name: "Acme Inc" },
          role: "developer",
        });
      }
      const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      const extraKey = options.keys?.[bearer];
      const defaultKey = bearer === FAKE_KEY && !revoked;
      if (!defaultKey && extraKey === undefined)
        return Response.json({ error: "invalid, expired or revoked API key" }, { status: 401 });
      if (options.failWith) return Response.json(options.failWith.body, { status: options.failWith.status });
      if (path === "/v1/whoami") {
        const slug = extraKey?.slug ?? "acme";
        const name = extraKey?.name ?? "Acme Inc";
        const keyName = extraKey?.keyName ?? "CLI on testbox";
        return Response.json({
          kind: "apikey",
          organization: "org_1",
          organization_slug: slug,
          organization_name: name,
          key: {
            id: "key_7f2a",
            name: keyName,
            permissions: { app: ["read", "write", "delete_own"], secret: ["list", "write"] },
          },
          created_by: { id: "u1", name: "Robin", email: "robin@example.test" },
        });
      }
      if (path === "/v1/keys/self" && request.method === "DELETE") {
        revoked = true;
        return Response.json({ revoked: true });
      }
      if (path === "/v1/assets/missing") {
        const wanted: string[] = JSON.parse(body).sha256;
        return Response.json({ missing: wanted.filter((h) => !blobs.has(h)) });
      }
      let m = /^\/v1\/assets\/blobs\/([0-9a-f]{64})$/.exec(path);
      if (m && request.method === "PUT") {
        blobs.add(m[1]!);
        return Response.json({ stored: true });
      }
      m = /^\/v1\/assets\/manifests\/([0-9a-f]{64})$/.exec(path);
      if (m && request.method === "PUT") {
        if (createHash("sha256").update(body).digest("hex") !== m[1])
          return Response.json({ error: "digest mismatch" }, { status: 400 });
        manifests.add(m[1]!);
        return Response.json({ ref: `assets/${m[1]}` });
      }
      if (path === "/v1/sources/missing" && request.method === "POST") {
        const wanted: string[] = JSON.parse(body).sha256;
        return Response.json({ missing: wanted.filter((h) => !sources.has(h)) });
      }
      m = /^\/v1\/sources\/([^/]+)$/.exec(path);
      if (m && request.method === "PUT") {
        if (raw.byteLength > 8 * MiB) return Response.json({ error: "source exceeds 8 MiB" }, { status: 413 });
        if (createHash("sha256").update(raw).digest("hex") !== m[1])
          return Response.json({ error: "digest mismatch" }, { status: 400 });
        sources.set(m[1]!, raw);
        return Response.json({ sha256: m[1], size: raw.byteLength, stored: true });
      }
      m = /^\/v1\/apps\/([^/]+)\/builds$/.exec(path);
      if (m && request.method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 20);
        return Response.json({ builds: [...builds.values()].reverse().slice(0, limit).map(view) });
      }
      if (m && request.method === "POST") {
        const sent = JSON.parse(body);
        if (mode === "disabled")
          return Response.json(
            { error: "builds are not enabled on this Cloud", reason: "builds-disabled" },
            { status: 503 },
          );
        if (mode === "no-builder")
          return Response.json({ error: "no builder is registered", reason: "no-builder" }, { status: 503 });
        if (mode === "queue-full")
          return Response.json(
            { error: "at most 2 builds at once per team; wait for one to finish", reason: "team-queue-full" },
            { status: 429 },
          );
        if (!appExists) {
          const full = refuseNewApp();
          if (full) return full;
        }
        // The build spec is stored in plaintext, so the real Cloud refuses secrets in it.
        const buildSpec = jsonObject(sent.spec ?? null) ?? {};
        if ("secrets" in buildSpec || "secrets_patch" in buildSpec)
          return Response.json({ error: "secrets do not belong in a build spec" }, { status: 400 });
        const refusedHosts = checkHosts(buildSpec);
        if (refusedHosts) return refusedHosts;
        const bundleBindings = jsonObject(jsonObject(sent.bundle ?? null)?.metadata ?? null)?.bindings;
        const metadataSecrets = (Array.isArray(bundleBindings) ? bundleBindings : [])
          .map((x) => jsonObject(x))
          .filter((x) => x?.type === "secret_text" && isString(x.text))
          .map((x) => String(x?.name));
        const refusedRequired = checkRequired(buildSpec, metadataSecrets);
        if (refusedRequired) return refusedRequired;
        if (sent.kind === "bundle") {
          // What the real Cloud does with kind "bundle" (design 032): the team may not have it, no builder may carry the emitter, and the spec may not
          // restate what the metadata says.
          if (mode === "bundle-closed")
            return Response.json(
              {
                error: 'kind must be "generated" (the bundle kind is not open to this team)',
                reason: "invalid",
                path: "kind",
              },
              { status: 400 },
            );
          if (mode === "no-bundle-builder")
            return Response.json(
              { error: "no builder carries the emitter", reason: "no-bundle-builder" },
              { status: 503 },
            );
          for (const key of ["bindings", "crons", "queue_consumers", "services"])
            if (key in buildSpec)
              return Response.json(
                {
                  error: `spec.${key} is not accepted with kind "bundle": the Cloud derives it from bundle.metadata`,
                  reason: "invalid",
                  path: `spec.${key}`,
                },
                { status: 400 },
              );
          const metaBindings = jsonObject(jsonObject(sent.bundle ?? null)?.metadata ?? null)?.bindings;
          for (const x of Array.isArray(metaBindings) ? metaBindings : []) {
            const binding = jsonObject(x);
            const target = isString(binding?.service) ? binding.service : undefined;
            if (binding?.type === "service" && target !== undefined && !(options.otherApps ?? []).includes(target))
              return Response.json(
                {
                  error: `service binding ${String(binding.name)}: this team has no app "${target}"`,
                  reason: "service-not-found",
                },
                { status: 400 },
              );
          }
          const modules = jsonObject(sent.bundle ?? null)?.modules;
          const named = Array.isArray(modules) ? modules.map((m) => jsonObject(m)) : [];
          if (named.length === 0 || named.some((m) => !isString(m?.sha256) || !sources.has(m.sha256)))
            return Response.json({ error: "a module is not uploaded", reason: "source-missing" }, { status: 409 });
        } else if (!sources.has(sent.source_sha256))
          return Response.json({ error: "source not uploaded", reason: "source-missing" }, { status: 409 });
        buildRequests.push(sent);
        lastProject = m[1]!;
        const reused = reusedWarning();
        const build: FakeBuild = {
          id: `bld_${++buildCount}`,
          body: sent,
          state: "queued",
          cached: mode === "cached",
          error: null,
          generation: null,
          polls: 0,
        };
        builds.set(build.id, build);
        if (mode === "cached") {
          finish(build);
          return Response.json({ ...view(build), ...reused }, { status: 200 });
        }
        return Response.json({ ...view(build), ...reused }, { status: 202 });
      }
      m = /^\/v1\/builds\/([^/]+)\/events$/.exec(path);
      if (m && request.method === "GET") {
        const build = builds.get(m[1]!);
        if (!build) return Response.json({ error: "no such build" }, { status: 404 });
        if (buildOptions.noEvents) return Response.json({ error: "events are down" }, { status: 502 });
        eventRequests.push(url.search);
        const after = Number(url.searchParams.get("after") ?? 0);
        const encoder = new TextEncoder();
        const drop = buildOptions.dropAfterLogs !== undefined && !dropped;
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (text: string) => controller.enqueue(encoder.encode(text));
            const frame = (event: string, data: JsonObject, id?: number) =>
              `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
            send(
              frame("state", {
                state: "queued",
                position: view(build).position,
                waiting: buildOptions.waiting ?? null,
              }),
            );
            send(": keepalive\n\n");
            send(frame("state", { state: "building", position: null, waiting: null }));
            let seq = 0;
            for (const text of logs) {
              seq++;
              if (seq <= after) continue;
              const body: JsonObject = buildOptions.steps
                ? {
                    text,
                    parts: text
                      .replace(/\n$/, "")
                      .split("\n")
                      .map((line) => ({ step: line.startsWith("built in") ? "compile" : "build", text: line })),
                  }
                : { text };
              const text1 = frame("log", body, seq);
              // Split each frame across two chunks to exercise the client's buffering.
              const cut = Math.floor(text1.length / 2);
              send(text1.slice(0, cut));
              await Bun.sleep(2);
              send(text1.slice(cut));
              if (drop && seq >= buildOptions.dropAfterLogs!) {
                dropped = true;
                controller.close();
                return;
              }
            }
            if (mode === "hang") return;
            if (buildOptions.steps) {
              send(
                frame("steps", {
                  steps: [
                    { key: "init", label: "Initializing build environment", state: "done", started_at: null, ms: 9000 },
                    { key: "build", label: "Building application", state: "done", started_at: null, ms: 12_900 },
                    { key: "compile", label: "Compiling", state: "done", started_at: null, ms: 4100 },
                    { key: "deploy", label: "Deploying", state: "done", started_at: null, ms: 800 },
                  ],
                }),
              );
            }
            finish(build);
            send(frame("done", view(build)));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      m = /^\/v1\/builds\/([^/]+)$/.exec(path);
      if (m && request.method === "GET") {
        const build = builds.get(m[1]!);
        if (!build) return Response.json({ error: "no such build" }, { status: 404 });
        if (mode !== "hang" && ++build.polls > 1) finish(build);
        return Response.json(view(build));
      }
      if (m && request.method === "DELETE") {
        const build = builds.get(m[1]!);
        if (!build) return Response.json({ error: "no such build" }, { status: 404 });
        cancels.push(build.id);
        if (build.state === "queued" || build.state === "building") build.state = "canceled";
        return Response.json(view(build));
      }
      m = /^\/v1\/modules\/([0-9a-f]{64})$/.exec(path);
      if (m && request.method === "PUT") {
        if (options.teamKey)
          return Response.json(
            { error: "module-upload-disabled", message: "modules are built by the Cloud" },
            { status: 403 },
          );
        modules.add(m[1]!);
        return Response.json({ sha256: m[1] });
      }
      const domainRoute = /^\/v1\/domains(?:\/([^/]+)(?:\/(verify))?)?$/.exec(path);
      if (domainRoute) {
        const host = domainRoute[1] ? decodeURIComponent(domainRoute[1]) : undefined;
        const view = (c: { host: string; state: string; routes: string[] }) => ({
          host: c.host,
          state: c.state,
          method: "txt",
          verified_at: null,
          last_checked_at: null,
          lost_at: null,
          lost_reason: c.state === "lost" ? "the name moved to another team" : null,
          created_at: new Date().toISOString(),
          txt:
            c.state === "verified"
              ? null
              : { type: "TXT", name: `_sproutboat-challenge.${c.host}`, value: `sproutboat-verify=tok-${c.host}` },
          routes: c.routes.map((key) => ({ project: lastProject, key })),
        });
        const write = request.method !== "GET";
        if (write && denied.has("domain:write")) return permissionDenied("domain:write");
        if (!write && denied.has("domain:read")) return permissionDenied("domain:read");
        if (!host && request.method === "GET") return Response.json({ domains: [...claims.values()].map(view) });
        if (!host && request.method === "POST") {
          const h = (parseBody(body) ?? {}).host;
          if (!isString(h) || !/^[a-z0-9.-]+\.[a-z]+$/.test(h) || h.endsWith(".sproutboat.app"))
            return Response.json({ error: "not a valid hostname", reason: "invalid-host" }, { status: 400 });
          const had = claims.get(h);
          if (!had) claims.set(h, { host: h, state: "pending", routes: [] });
          return Response.json(view(claims.get(h)!), { status: had ? 200 : 201 });
        }
        const claim = host ? claims.get(host) : undefined;
        if (!claim) return Response.json({ error: "no such domain claim", reason: "no-claim" }, { status: 404 });
        if (domainRoute[2] === "verify" && request.method === "POST") {
          if (claim.state !== "verified") {
            if (options.domains?.heldByOther?.includes(claim.host))
              return Response.json(
                {
                  error:
                    "this name is already verified for another team. If that team removes its DNS record it can be claimed here; your claim stays pending",
                  reason: "host-claimed",
                },
                { status: 409 },
              );
            if (!options.domains?.published?.includes(claim.host))
              return Response.json(
                { error: "the TXT record is not there yet", reason: "txt-missing", expected: view(claim).txt },
                { status: 400 },
              );
            claim.state = "verified";
          }
          return Response.json(view(claim));
        }
        if (request.method === "DELETE") {
          if (claim.state === "verified" && claim.routes.length)
            return Response.json(
              { error: "an app of this team still routes this name; remove its routes first", reason: "domain-in-use" },
              { status: 409 },
            );
          claims.delete(claim.host);
          return Response.json({ deleted: claim.host });
        }
      }
      if (path === "/v1/apps" && request.method === "GET") {
        const apps = [...(options.otherApps ?? []), ...(appExists ? [lastProject] : [])];
        return Response.json({
          apps: [...new Set(apps)].map((project) => ({ project, app_id: fakeAppId(project), record_generation: 1 })),
        });
      }
      m = /^\/v1\/apps\/([^/]+)\/d1\/([^/]+)\/query$/.exec(path);
      if (m && request.method === "POST") {
        if (options.dataFailure) return dataFailureReply(options.dataFailure);
        if (!appExists) return Response.json({ error: "no such app" }, { status: 404 });
        const db = databases.get(m[2]!);
        if (!db) return Response.json({ error: "no such database", reason: "no-database" }, { status: 404 });
        const sent = parseBody(body) ?? {};
        d1Requests.push(sent);
        const statements = (Array.isArray(sent.statements) ? sent.statements : []).flatMap((item) => {
          const entry = jsonObject(item);
          // SAFETY: the CLI sends only JSON scalars as bound parameters, which bun:sqlite binds directly.
          const params = Array.isArray(entry?.params) ? (entry.params as (string | number | null)[]) : undefined;
          return entry && isString(entry.sql) ? [{ sql: entry.sql, params }] : [];
        });
        if (denied.has("data:read")) return dataDenied("data:read");
        if (
          denied.has("data:write") &&
          statements.some((entry) => splitSql(entry.sql).some((sql) => !/^\s*(select|pragma)\b/i.test(sql)))
        )
          return dataDenied("data:write");
        const results: JsonObject[] = [];
        let index = 0;
        try {
          db.run("BEGIN");
          for (const [at, entry] of statements.entries()) {
            index = at;
            for (const sql of entry.params ? [entry.sql] : splitSql(entry.sql)) {
              const q = db.query(sql);
              // SAFETY: bun:sqlite rows are plain objects of SQLite values.
              const rows = q.columnNames.length > 0 ? (q.all(...(entry.params ?? [])) as JsonObject[]) : [];
              const info =
                q.columnNames.length > 0 ? { changes: 0, lastInsertRowid: 0 } : q.run(...(entry.params ?? []));
              results.push({
                success: true,
                results: rows,
                meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid), duration: 0.1 },
              });
            }
          }
          db.run("COMMIT");
        } catch (error) {
          db.run("ROLLBACK");
          return Response.json(
            { error: error instanceof Error ? error.message : String(error), reason: "sql-error", statement: index },
            { status: 400 },
          );
        }
        return Response.json({ results });
      }
      m = /^\/v1\/apps\/([^/]+)\/r2\/([^/]+)\/objects\/(.+)$/.exec(path);
      if (m) {
        const method = request.method;
        const invalid = (message: string, field = "key") =>
          Response.json({ error: message, reason: "invalid", path: field }, { status: 400 });
        const need = method === "GET" ? "data:read" : "data:write";
        if (denied.has(need)) return dataDenied(need);
        // The Cloud refuses an encoded dot, slash or backslash before decoding, and then the decoded key's own rules.
        if (/%(2e|2f|5c)/i.test(m[3]!)) return invalid("the key has an encoded dot, slash or backslash");
        let key: string;
        try {
          key = decodeURIComponent(m[3]!);
        } catch {
          return invalid("the key is not valid UTF-8");
        }
        const bytesLong = new TextEncoder().encode(key).length;
        if (bytesLong < 1 || bytesLong > 1024) return invalid("the key must be 1 to 1024 bytes");
        // oxlint-disable-next-line no-control-regex -- the pattern exists to match control characters
        if (/[\u0000-\u001f\u007f-\u009f\\]/.test(key))
          return invalid("the key has a control character or a backslash");
        if (key.split("/").some((part) => part === "" || part === "." || part === ".."))
          return invalid("the key has an empty, . or .. segment");
        if (options.dataFailure) return dataFailureReply(options.dataFailure);
        if (!appExists) return Response.json({ error: "no such app" }, { status: 404 });
        if (!buckets.has(m[2]!))
          return Response.json({ error: "no such bucket", reason: "no-bucket" }, { status: 404 });
        if (method === "PUT") {
          const declared = request.headers.get("content-length") ?? request.headers.get("x-declared-length");
          putRequests.push({ key, headers: Object.fromEntries(request.headers.entries()) });
          if (declared === null)
            return Response.json({ error: "length required", reason: "length-required" }, { status: 411 });
          if (!/^\d+$/.test(declared)) return invalid("the declared length is not a number", "body");
          if (Number(declared) > 64 * 1024 * 1024)
            return Response.json({ error: "too large", reason: "too-large" }, { status: 413 });
          if (Number(declared) !== raw.byteLength)
            return invalid("the body does not match its declared length", "body");
          const headers: Record<string, string> = {};
          for (const name of [
            "content-type",
            "content-disposition",
            "content-encoding",
            "content-language",
            "expires",
          ]) {
            const value = request.headers.get(name);
            if (value !== null) headers[name] = value;
          }
          const cacheControl = request.headers.get("x-object-cache-control");
          if (cacheControl !== null) headers["cache-control"] = cacheControl;
          const etag = new Bun.CryptoHasher("sha256").update(raw).digest("hex").slice(0, 32);
          objects.set(`${m[2]}/${key}`, { bytes: raw, headers, etag });
          return Response.json({ key, size: raw.byteLength, etag: `"${etag}"` });
        }
        if (method === "DELETE") {
          objects.delete(`${m[2]}/${key}`);
          return Response.json({ key, deleted: true });
        }
        const found = objects.get(`${m[2]}/${key}`);
        if (!found) return Response.json({ error: "no such object", reason: "no-object" }, { status: 404 });
        // A GET never lets the browser interpret the object; its own metadata is only reported, as x-object-* headers.
        const reply = new Headers({
          "content-type": "application/octet-stream",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
          "content-disposition": "attachment",
          "cache-control": "no-store",
          etag: `"${found.etag}"`,
        });
        for (const [name, value] of Object.entries(found.headers)) reply.set(`x-object-${name}`, value);
        return new Response(found.bytes, { headers: reply });
      }
      m = /^\/v1\/apps\/([^/]+)\/secrets$/.exec(path);
      if (m && request.method === "PATCH") {
        if (denied.has("secret:write")) return permissionDenied("secret:write");
        if (!appExists) return Response.json({ error: "no such app" }, { status: 404 });
        const patch = JSON.parse(body);
        const left = (Array.isArray(patch.delete) ? patch.delete : [])
          .map(String)
          .filter((k: string) => !(k in (jsonObject(patch.set ?? null) ?? {})));
        const refusedDelete = refuseRequiredDelete(left);
        if (refusedDelete) return refusedDelete;
        for (const [k, v] of Object.entries(jsonObject(patch.set ?? null) ?? {})) secretStore.set(k, String(v));
        for (const k of Array.isArray(patch.delete) ? patch.delete : []) secretStore.delete(String(k));
        generation++;
        patches.push(patch);
        return Response.json({
          app_id: fakeAppId(m[1]!),
          record_generation: generation,
          names: [...secretStore.keys()].sort(),
          warnings: undeclaredWarnings(
            options.declaredSecrets,
            Object.keys(jsonObject(patch.set ?? null) ?? {}).sort(),
          ),
        });
      }
      m = /^\/v1\/apps\/([^/]+)\/secrets(?:\/([^/]+))?$/.exec(path);
      if (m) {
        const need = request.method === "GET" ? "secret:list" : "secret:write";
        if (denied.has(need)) return permissionDenied(need);
        if (!appExists) return Response.json({ error: "no such app" }, { status: 404 });
        if (request.method === "GET" && !m[2]) return Response.json({ secrets: [...secretStore.keys()].sort() });
        if (request.method === "PUT" && m[2]) {
          secretStore.set(m[2], String(JSON.parse(body).value));
          generation++;
          return Response.json({
            app_id: fakeAppId(m[1]!),
            record_generation: generation,
            name: m[2],
            warnings: undeclaredWarnings(options.declaredSecrets, [m[2]]),
          });
        }
        if (request.method === "DELETE" && m[2]) {
          const refusedDelete = secretStore.has(m[2]) ? refuseRequiredDelete([m[2]]) : null;
          if (refusedDelete) return refusedDelete;
          if (!secretStore.delete(m[2])) return Response.json({ error: "no such secret" }, { status: 404 });
          generation++;
          return Response.json({ app_id: fakeAppId(m[1]!), record_generation: generation, name: m[2] });
        }
      }
      if (path === "/v1/limits" && request.method === "GET") {
        const full = refuseNewApp();
        return Response.json({
          enabled: true,
          limits: { apps: 5 },
          overridden: [],
          usage: { apps: full ? 5 : 1 },
          new_app_refusal: full ? { reason: "quota-apps", message: options.appLimitMessage } : null,
        });
      }
      m = /^\/v1\/apps\/([^/]+)$/.exec(path);
      if (m && request.method === "DELETE") {
        if (options.denyDelete) return Response.json({ error: "forbidden", need: "app:delete" }, { status: 403 });
        if (!appExists) return Response.json({ error: "not found" }, { status: 404 });
        appExists = false;
        return Response.json({ deleted: true });
      }
      if (m && request.method === "GET") {
        if (!appExists) return Response.json({ error: "no such app" }, { status: 404 });
        const state = applies.length > 1 ? applies.shift()! : applies[0]!;
        const certState = certStates.length > 1 ? certStates.shift()! : certStates[0];
        const hosts = Array.isArray(spec.hosts) ? spec.hosts.filter(isString) : [];
        return Response.json({
          app_id: m[1],
          record_generation: generation,
          spec,
          // undefined drops out of the JSON: no routes, as on a Cloud that reports no certificate state
          routes: certState
            ? hosts.map((key) => ({
                key,
                host: key,
                path: "",
                kind: "platform",
                cert: { state: certState, error: certState === "failed" ? "dns timeout" : null, expires_at: null },
              }))
            : undefined,
          apply: {
            state,
            applied_generation: state === "applied" ? generation : null,
            error: state === "failed" ? "module failed to load" : null,
          },
        });
      }
      if (m && request.method === "PUT") {
        const sent = JSON.parse(body);
        if (!modules.has(sent.module.sha256)) return Response.json({ error: "module not uploaded" }, { status: 400 });
        const refused = checkAndStore(sent, m[1]!);
        if (refused) return refused;
        spec = stored(sent);
        // The Cloud's PUT: a spec with the key replaces the list (an empty one clears it), a spec without it keeps it.
        if ("required_secrets" in sent)
          liveRequired = Array.isArray(sent.required_secrets) ? sent.required_secrets.filter(isString) : [];
        lastProject = m[1]!;
        const reused = reusedWarning();
        appExists = true;
        generation++;
        return Response.json({
          app_id: m[1],
          record_generation: generation,
          host_id: "h1",
          placement_generation: 1,
          ...reused,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    modules,
    blobs,
    manifests,
    sources,
    buildRequests,
    d1Requests,
    /** Objects in the fake host's buckets, by `<BUCKET>/<key>`; `headers` are the stored metadata (content-type, cache-control, ...). */
    objects,
    putRequests,
    databases,
    eventRequests,
    cancels,
    get tokenPolls() {
      return tokenPolls;
    },
    /** The key names the device login minted, in order. */
    mintedKeyNames,
    get revoked() {
      return revoked;
    },
    written,
    patches,
    get secrets() {
      return Object.fromEntries([...secretStore.entries()].sort());
    },
    /** The names the live version requires (what a landed build's spec.required_secrets said). */
    get required() {
      return liveRequired;
    },
    get spec() {
      return spec;
    },
    stop: () => server.stop(true),
  };
}
