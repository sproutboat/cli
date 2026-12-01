/**
 * Local KV and R2: the files `sproutboat dev` keeps in .sproutboat/dev (or `--persist-to`), through the broker dev runs.
 * Which file holds a binding is decided as build.ts decides it: one that pins an id lives in resources/<id>.sqlite,
 * any other in state.sqlite under its binding name.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createBroker, encodeV1, type Bindings, type Frame } from "./broker";
import { CloudError } from "./cloud";
import { resourceRefs, type SproutboatConfig } from "./config";
import { isBoolean, isSafeInteger, isString, jsonObject, parseJsonValue, type JsonValue } from "./json";
import type { Selector } from "./storage-cli";
import type { ObjectTarget } from "./r2-objects";

export const LOCAL_STATE_DIR = ".sproutboat/dev";
const TOKEN = "sproutboat-local";

export type LocalStore = {
  /** One broker call. Binary request and reply bodies travel as bytes, not through a string. */
  rpc(msg: Frame, bytes?: Uint8Array): Promise<{ reply: Frame; bytes: Uint8Array }>;
  /** Where the files are, for the note a command prints. */
  directory: string;
  close(): void;
};

export function localStateDirectory(projectDir: string, persistTo?: string): string {
  return resolve(projectDir, persistTo ?? LOCAL_STATE_DIR);
}

/** The broker over the dev state directory, with the KV and R2 bindings of the project's config. */
export function openLocalStore(input: {
  projectDir: string;
  config: SproutboatConfig;
  persistTo?: string;
}): LocalStore {
  const directory = localStateDirectory(input.projectDir, input.persistTo);
  mkdirSync(directory, { recursive: true });
  const kv = resourceRefs(input.config.kv_namespaces);
  const r2 = resourceRefs(input.config.r2_buckets);
  const resources: Bindings["resources"] = {};
  for (const [kind, refs] of [
    ["kv", kv],
    ["r2", r2],
  ] as const)
    for (const ref of refs) if (ref.id) resources[ref.binding] = { kind, id: ref.id };
  const broker = createBroker({
    db: resolve(directory, "state.sqlite"),
    dataDir: resolve(directory, "d1"),
    resourceDir: resolve(directory, "resources"),
    token: TOKEN,
    bindings: { kv: kv.map((ref) => ref.binding), r2: r2.map((ref) => ref.binding), resources },
  });
  return {
    directory,
    close: () => broker.close(),
    async rpc(msg, bytes) {
      const frame = await broker.handleFrame(encodeV1({ ...msg, token: TOKEN }, bytes));
      // [u32 length][0x01][u32 json length][json][bytes]
      const payload = frame.subarray(4);
      const jsonLength = payload.readUInt32LE(1);
      const reply = jsonObject(parseJsonValue(payload.subarray(5, 5 + jsonLength).toString("utf8")));
      if (!reply) throw new CloudError("the local store answered with something that is not JSON");
      if (reply.ok === false) throw new CloudError(isString(reply.error) ? reply.error : "the local store failed");
      return { reply, bytes: new Uint8Array(payload.subarray(5 + jsonLength)) };
    },
  };
}

/** The binding a KV command means, found in the project's config: by `--binding`, by the id a binding pins, or by the old positional name (also a binding's). */
export function localKvBinding(config: SproutboatConfig, selector: Selector): string {
  const refs = resourceRefs(config.kv_namespaces);
  const missing = (what: string): never => {
    throw new CloudError(
      refs.length === 0
        ? `the config has no kv_namespaces, so there is no KV binding ${what}`
        : `no KV binding ${what} in the config (it has: ${refs.map((ref) => ref.binding).join(", ")}); local KV is the storage of a binding of this project`,
    );
  };
  if (selector.by === "id")
    return refs.find((ref) => ref.id === selector.id)?.binding ?? missing(`with the id "${selector.id}"`);
  const name = selector.by === "binding" ? selector.binding : selector.name;
  return refs.find((ref) => ref.binding === name)?.binding ?? missing(`"${name}"`);
}

// ---- KV ----

export type KvIo = {
  log(line: string): void;
  note(line: string): void;
  /** Writes `parts` to a file that must not exist unless `force`. */
  writeFile(path: string, parts: string[], force: boolean): Promise<void>;
  readText(path: string): Promise<string>;
  stdinText(): Promise<string>;
};

/** What a stored value reads as text: a row an app wrote from bytes holds them one per character. */
function textOf(reply: Frame): string {
  const value = isString(reply.value) ? reply.value : "";
  return reply.binary === true ? Buffer.from(value, "latin1").toString("utf8") : value;
}

const LIST_PAGE = 1000;

async function listKeys(
  store: LocalStore,
  ns: string,
  prefix: string,
  cursor: string,
  limit: number | undefined,
): Promise<{ keys: string[]; cursor: string | null }> {
  const keys: string[] = [];
  let next = cursor;
  for (;;) {
    const { reply } = await store.rpc({
      op: "kv.list",
      ns,
      prefix,
      cursor: next,
      limit: limit === undefined ? LIST_PAGE : Math.min(limit - keys.length, LIST_PAGE),
    });
    keys.push(...(Array.isArray(reply.keys) ? reply.keys.filter(isString) : []));
    next = isString(reply.cursor) ? reply.cursor : "";
    if (reply.list_complete !== false || next === "") return { keys, cursor: null };
    if (limit !== undefined && keys.length >= limit) return { keys, cursor: next };
  }
}

function positiveInteger(text: string | undefined, flag: string): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new CloudError(`${flag} must be a whole number of 1 or more`);
  return value;
}

/** `kv key list | get | put | delete` on the local store. `args` are the arguments after the verb, namespace already taken out. */
export async function localKvKey(
  store: LocalStore,
  ns: string,
  verb: "list" | "get" | "put" | "delete",
  args: string[],
  io: KvIo,
  helpers: {
    option(args: string[], flag: string): string | undefined;
    takePositional(args: string[]): string | undefined;
  },
): Promise<void> {
  const { option, takePositional } = helpers;
  if (verb === "list") {
    const prefix = option(args, "--prefix") ?? "";
    const cursor = option(args, "--cursor") ?? "";
    const limit = positiveInteger(option(args, "--limit"), "--limit");
    io.log(JSON.stringify(await listKeys(store, ns, prefix, cursor, limit)));
    return;
  }
  const key = takePositional(args);
  if (!key) throw new CloudError(`kv key ${verb}: missing <key>`);
  if (verb === "get") {
    const { reply } = await store.rpc({ op: "kv.get", ns, key });
    // Wrangler: "Value not found", and the command succeeds.
    if (reply.found !== true) return io.note("Value not found");
    const value = textOf(reply);
    const output = option(args, "--output");
    if (output) await io.writeFile(output, [value], args.includes("--force"));
    else io.log(args.includes("--text") ? value : JSON.stringify({ key, value }, null, 2));
    return;
  }
  if (verb === "put") {
    const path = option(args, "--path");
    const positional = takePositional(args);
    if (path && positional) throw new CloudError("kv key put: use a value or --path, not both");
    const value = path ? await io.readText(path) : (positional ?? (await io.stdinText()));
    await store.rpc({ op: "kv.put", ns, key, value });
    io.log(`set ${key}`);
    return;
  }
  // Like Wrangler, a key is deleted without asking.
  await store.rpc({ op: "kv.delete", ns, key });
  io.log(`deleted ${key}`);
}

/** `kv bulk get | put | delete` on the local store; the file is Wrangler's (an array of keys, or of `{ key, value, ... }`). */
export async function localKvBulk(
  store: LocalStore,
  ns: string,
  verb: "get" | "put" | "delete",
  input: string,
  args: string[],
  io: KvIo,
  option: (args: string[], flag: string) => string | undefined,
): Promise<void> {
  const entries = parseJsonValue(await io.readText(input));
  if (!Array.isArray(entries) || entries.length === 0)
    throw new CloudError("bulk input must be a non-empty JSON array");
  const keyOf = (entry: JsonValue, at: number): string => {
    const key = isString(entry) ? entry : jsonObject(entry)?.key;
    if (!isString(key) || key === "")
      throw new CloudError(`bulk ${verb}: entry ${at + 1} has no key (each is a key or an object with a "key")`);
    return key;
  };
  let result: JsonValue;
  if (verb === "get") {
    const rows: JsonValue[] = [];
    for (const [at, entry] of entries.entries()) {
      const key = keyOf(entry, at);
      const { reply } = await store.rpc({ op: "kv.get", ns, key });
      rows.push({ key, value: reply.found === true ? textOf(reply) : null });
    }
    result = rows;
  } else if (verb === "delete") {
    for (const [at, entry] of entries.entries()) await store.rpc({ op: "kv.delete", ns, key: keyOf(entry, at) });
    result = { deleted: entries.length, failures: [] };
  } else {
    for (const [at, entry] of entries.entries()) {
      const key = keyOf(entry, at);
      const object = jsonObject(entry);
      const value = object?.value;
      if (!object || !isString(value))
        throw new CloudError(`bulk put: entry ${at + 1} ("${key}") needs a string "value"`);
      const message: Frame = { op: "kv.put", ns, key, value };
      if (object.base64 === true) {
        message.value = Buffer.from(value, "base64").toString("latin1");
        message.binary = true;
      }
      if (isSafeInteger(object.expiration_ttl)) message.expirationTtl = object.expiration_ttl;
      if (isSafeInteger(object.expiration)) message.expiration = object.expiration;
      if (object.metadata !== undefined) message.metadata = JSON.stringify(object.metadata);
      await store.rpc(message);
    }
    result = { written: entries.length, failures: [] };
  }
  const output = option(args, "--output");
  const text = JSON.stringify(result, null, 2);
  if (output) await io.writeFile(output, [`${text}\n`], args.includes("--force"));
  else io.log(text);
}

// ---- R2 ----

/** An R2 bucket (a binding of the project) in the local store, as the object commands see it: the answers a Cloud bucket gives. */
export function localObjectTarget(store: LocalStore, app: string, bucket: string): ObjectTarget {
  return {
    community: false,
    bucket,
    app,
    async request(method, key, init = {}) {
      if (method === "GET") {
        const { reply, bytes } = await store.rpc({ op: "r2.get", bucket, key });
        if (reply.found !== true) return Response.json({ reason: "no-object" }, { status: 404 });
        const object = jsonObject(reply.object ?? null);
        const type = jsonObject(object?.httpMetadata ?? null)?.contentType;
        return new Response(Buffer.from(bytes), { headers: isString(type) ? { "x-object-content-type": type } : {} });
      }
      if (method === "DELETE") {
        await store.rpc({ op: "r2.delete", bucket, key });
        return new Response(null, { status: 204 });
      }
      const body = init.body ?? new Uint8Array(0);
      const headers = init.headers ?? {};
      const fields: Array<[string, string | undefined]> = [
        ["contentType", headers["content-type"]],
        ["contentDisposition", headers["content-disposition"]],
        ["contentEncoding", headers["content-encoding"]],
        ["contentLanguage", headers["content-language"]],
        ["cacheControl", headers["x-object-cache-control"]],
        ["cacheExpiry", headers.expires],
      ];
      const httpMetadata: Record<string, string> = {};
      for (const [field, value] of fields) if (value !== undefined) httpMetadata[field] = value;
      await store.rpc({ op: "r2.put", bucket, key, httpMetadata, customMetadata: {} }, body);
      // What the runtime does after every put: an object's etag is the MD5 of its bytes.
      const head = (await store.rpc({ op: "r2.head", bucket, key })).reply.object;
      const object = jsonObject(head ?? null);
      const md5 = createHash("md5").update(body).digest("hex");
      if (object && isString(object.etag)) await store.rpc({ op: "r2.md5", bucket, key, etag: object.etag, md5 });
      return Response.json({ etag: md5 });
    },
  };
}
