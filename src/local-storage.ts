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
import {
  isBoolean,
  isSafeInteger,
  isString,
  jsonObject,
  parseJsonValue,
  type JsonObject,
  type JsonValue,
} from "./json";
import type { Selector } from "./storage-cli";
import type { ObjectTarget } from "./r2-objects";
import { LOCAL_LOCATION } from "./wrangler-output";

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

/**
 * The namespace a KV command means, found in the project's config: by `--binding`, by the id a binding pins, or by the
 * old positional name (also a binding's). `display` is what Wrangler's messages call it: `binding: "KV" (id: "...")`, with
 * the id only when the binding pins one (a Wrangler config's Cloudflare id is not kept, so its bindings have none).
 */
export function localKvBinding(config: SproutboatConfig, selector: Selector): KvNamespace {
  const refs = resourceRefs(config.kv_namespaces);
  if (selector.by === "id") {
    const found = refs.find((ref) => ref.id === selector.id);
    if (!found)
      throw new CloudError(
        `no KV binding with the id "${selector.id}" in the config${refs.length === 0 ? "" : ` (it has: ${refs.map((ref) => ref.binding).join(", ")})`}; local KV is the storage of a binding of this project`,
      );
    return { binding: found.binding, display: `id: "${selector.id}"` };
  }
  const name = selector.by === "binding" ? selector.binding : selector.name;
  if (refs.length === 0)
    throw new CloudError(
      'No KV namespaces are configured in your config. Use `--namespace-id` to specify the namespace directly, or add a "kv_namespaces" entry to your config.',
    );
  const found = refs.find((ref) => ref.binding === name);
  if (!found)
    throw new CloudError(
      `No KV namespace with binding "${name}" was found in the "kv_namespaces" section of your config. Check the binding name is correct, or use \`--namespace-id\` instead.`,
    );
  return { binding: found.binding, display: `binding: "${found.binding}"${found.id ? ` (id: "${found.id}")` : ""}` };
}

// ---- KV ----

/** A KV namespace as the commands name it: the binding it is stored under, and how Wrangler's messages call it. */
export type KvNamespace = { binding: string; display: string };

/**
 * What a KV command prints and reads, so the text can be tested: `write` is stdout as bytes (a value is written as
 * stored, with no newline added), `log` is a line on stdout, `warn` a line on stderr.
 */
export type KvIo = {
  write(bytes: Uint8Array): void;
  log(line: string): void;
  warn(line: string): void;
  readFile(path: string): Promise<Buffer>;
  /** True in a terminal: a bulk delete without --force then asks. Otherwise it goes ahead, as in Wrangler. */
  interactive: boolean;
  confirm(question: string): Promise<boolean>;
};

/** A stored value as bytes: a row an app wrote from bytes holds them one per character. */
function bytesOf(reply: Frame): Buffer {
  const value = isString(reply.value) ? reply.value : "";
  return Buffer.from(value, reply.binary === true ? "latin1" : "utf8");
}

const LIST_PAGE = 1000;

/** Every key of the namespace with the prefix, as Wrangler lists them: `{ name, expiration?, metadata? }`, in key order. */
async function listKeys(store: LocalStore, ns: string, prefix: string): Promise<JsonValue[]> {
  const entries: JsonValue[] = [];
  let cursor = "";
  for (;;) {
    const { reply } = await store.rpc({ op: "kv.list", ns, prefix, cursor, limit: LIST_PAGE });
    for (const entry of Array.isArray(reply.entries) ? reply.entries : []) {
      const row = jsonObject(entry);
      if (!row || !isString(row.name)) continue;
      const out: JsonObject = { name: row.name };
      if (isSafeInteger(row.expiration)) out.expiration = row.expiration;
      if (isString(row.metadata)) {
        try {
          out.metadata = parseJsonValue(row.metadata);
        } catch {
          // a metadata string that is not JSON is not shown
        }
      }
      entries.push(out);
    }
    cursor = isString(reply.cursor) ? reply.cursor : "";
    if (reply.list_complete !== false || cursor === "") return entries;
  }
}

/** Wrangler's argument for `--ttl` and `--expiration`: a number. */
function numberFlag(text: string | undefined, flag: string): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (text.trim() === "" || Number.isNaN(value)) throw new CloudError(`Invalid value for ${flag}: ${text}`);
  return value;
}

/** `--metadata`: a JSON object, as Wrangler checks it. */
function metadataFlag(text: string | undefined): JsonValue | undefined {
  if (text === undefined) return undefined;
  let parsed: JsonValue;
  try {
    parsed = parseJsonValue(text);
  } catch {
    throw new CloudError(`--metadata must be valid JSON. Received: ${text}`);
  }
  if (parsed === null || Array.isArray(parsed) || jsonObject(parsed) === undefined)
    throw new CloudError(`--metadata must be a JSON object. Received: ${text}`);
  return parsed;
}

const utf8 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8");

/** Bytes that are not UTF-8 are stored one per character, as an app's own byte write is. */
function storedForm(bytes: Buffer) {
  try {
    return { value: new TextDecoder("utf-8", { fatal: true }).decode(bytes), binary: false };
  } catch {
    return { value: bytes.toString("latin1"), binary: true };
  }
}

/**
 * `kv key list | get | put | delete` on the local store, printing what Wrangler 4.170.0 prints. `args` are the arguments
 * after the verb, namespace already taken out.
 */
export async function localKvKey(
  store: LocalStore,
  ns: KvNamespace,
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
    io.log(JSON.stringify(await listKeys(store, ns.binding, prefix), null, 2));
    return;
  }
  const key = takePositional(args);
  if (!key) throw new CloudError("Not enough non-option arguments: got 0, need at least 1");
  if (verb === "get") {
    const { reply } = await store.rpc({ op: "kv.get", ns: ns.binding, key });
    if (reply.found !== true) return io.log("Value not found");
    const bytes = bytesOf(reply);
    if (args.includes("--text")) io.log(utf8(bytes));
    else io.write(bytes);
    return;
  }
  if (verb === "put") {
    // Wrangler checks the flags before it prints anything, and reads the file before it says what it is writing.
    const path = option(args, "--path");
    const metadata = metadataFlag(option(args, "--metadata"));
    const ttl = numberFlag(option(args, "--ttl"), "--ttl");
    const expiration = numberFlag(option(args, "--expiration"), "--expiration");
    const inline = takePositional(args);
    io.write(Buffer.from(LOCAL_LOCATION));
    const metadataLog = metadata === undefined ? "" : ` with metadata "${JSON.stringify(metadata)}"`;
    const stored = path !== undefined ? storedForm(await readInput(io, path)) : { value: inline ?? "", binary: false };
    if (path !== undefined)
      io.log(`Writing the contents of ${path} to the key "${key}" on namespace ${ns.display}${metadataLog}.`);
    else io.log(`Writing the value "${inline}" to key "${key}" on namespace ${ns.display}${metadataLog}.`);
    if (ttl !== undefined && ttl < 60)
      throw new CloudError(`KV PUT failed: 400 Invalid expiration_ttl of ${ttl}. Expiration TTL must be at least 60.`);
    const message: Frame = { op: "kv.put", ns: ns.binding, key, ...stored };
    if (ttl !== undefined) message.expirationTtl = ttl;
    if (expiration !== undefined) message.expiration = expiration;
    if (metadata !== undefined) message.metadata = JSON.stringify(metadata);
    await store.rpc(message);
    return;
  }
  // Like Wrangler, a key is deleted without asking.
  io.write(Buffer.from(LOCAL_LOCATION));
  io.log(`Deleting the key "${key}" on namespace ${ns.display}.`);
  await store.rpc({ op: "kv.delete", ns: ns.binding, key });
}

/** A file the command was given, or Wrangler's `Could not read file: <path>` with the reason under it. */
async function readInput(io: KvIo, path: string): Promise<Buffer> {
  try {
    return await io.readFile(path);
  } catch (error) {
    throw new CloudError(`Could not read file: ${path}\n\n${error instanceof Error ? error.message : String(error)}`);
  }
}

/** JavaScript's `typeof` for a parsed JSON value (so `null` and an array are "object"), for Wrangler's messages. */
function typeName(value: JsonValue | undefined): string {
  if (value === undefined) return "undefined";
  if (isString(value)) return "string";
  if (isBoolean(value)) return "boolean";
  if (value === null || Array.isArray(value) || jsonObject(value) !== undefined) return "object";
  return "number";
}

const KEY_VALUE_FIELDS = new Set(["key", "value", "expiration", "expiration_ttl", "metadata", "base64"]);

/** Wrangler's `isKVKeyValue`: a `key` and a `value` that are strings, and optional fields of the right types. */
function isKeyValue(entry: JsonValue): entry is Record<string, JsonValue> {
  const object = jsonObject(entry);
  if (!object) return false;
  const optional = (name: string, type: string) => object[name] === undefined || typeName(object[name]) === type;
  return (
    isString(object.key) &&
    isString(object.value) &&
    optional("expiration", "number") &&
    optional("expiration_ttl", "number") &&
    optional("base64", "boolean") &&
    optional("metadata", "object")
  );
}

/** The keys of a `bulk get` or `bulk delete` file: strings, or objects with a `name` (what `kv key list` prints). */
function keysOf(content: JsonValue, file: string): string[] {
  const keys: string[] = [];
  const errors: string[] = [];
  for (const [at, item] of (Array.isArray(content) ? content : []).entries()) {
    const key = isString(item) ? item : jsonObject(item)?.name;
    if (isString(key)) keys.push(key);
    else errors.push(`The item at index ${at} is type: "${typeName(item)}" - ${JSON.stringify(item)}`);
  }
  if (errors.length > 0)
    throw new CloudError(
      `Unexpected JSON input from "${file}".\nExpected an array of strings or objects with a "name" key.\n${errors.join("\n")}`,
    );
  return keys;
}

function readJson(text: string, file: string): JsonValue {
  try {
    return parseJsonValue(text);
  } catch (error) {
    throw new CloudError(`Could not parse ${file} as JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `kv bulk get | put | delete` on the local store, printing what Wrangler 4.170.0 prints. */
export async function localKvBulk(
  store: LocalStore,
  ns: KvNamespace,
  verb: "get" | "put" | "delete",
  input: string,
  args: string[],
  io: KvIo,
): Promise<void> {
  if (verb === "delete") {
    io.write(Buffer.from(LOCAL_LOCATION));
    if (!args.includes("--yes")) {
      const question = `Are you sure you want to delete all the keys read from "${input}" from kv-namespace ${ns.display}?`;
      let go = true;
      if (io.interactive) go = await io.confirm(question);
      else io.log(`? ${question}\n🤖 Using fallback value in non-interactive context: yes`);
      if (!go) return io.log(`Not deleting keys read from "${input}".`);
    }
  } else if (verb === "put") io.write(Buffer.from(LOCAL_LOCATION));
  const content = readJson(utf8(await readInput(io, input)), input);
  if (verb === "get") {
    if (!Array.isArray(content))
      throw new CloudError(`Unexpected JSON input from "${input}".\nExpected an array of strings but got:\n${content}`);
    const out: JsonObject = {};
    for (const key of keysOf(content, input)) {
      const { reply } = await store.rpc({ op: "kv.get", ns: ns.binding, key });
      out[key] = { value: reply.found === true ? utf8(bytesOf(reply)) : null };
    }
    io.log(JSON.stringify(out, null, 2));
    return;
  }
  if (verb === "delete") {
    if (!Array.isArray(content))
      throw new CloudError(`Unexpected JSON input from "${input}".\nExpected an array of strings but got:\n${content}`);
    for (const key of keysOf(content, input)) await store.rpc({ op: "kv.delete", ns: ns.binding, key });
    io.log("Success!");
    return;
  }
  if (!Array.isArray(content))
    throw new CloudError(
      `Unexpected JSON input from "${input}".\nExpected an array of key-value objects but got type "${typeName(content)}".`,
    );
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const [at, entry] of content.entries()) {
    if (!isKeyValue(entry)) {
      if (errors.length < 13)
        errors.push(errors.length === 12 ? "..." : `The item at index ${at} is ${JSON.stringify(entry)}`);
      continue;
    }
    const extra = Object.keys(entry).filter((field) => !KEY_VALUE_FIELDS.has(field));
    if (extra.length > 0 && warnings.length < 13)
      warnings.push(
        warnings.length === 12
          ? "..."
          : `The item at index ${at} contains unexpected properties: ${JSON.stringify(extra)}.`,
      );
  }
  if (warnings.length > 0) io.warn(`Unexpected key-value properties in "${input}".\n${warnings.join("\n")}`);
  if (errors.length > 0)
    throw new CloudError(
      `Unexpected JSON input from "${input}".\nEach item in the array should be an object that matches:\n\ninterface KeyValue {\n  key: string;\n  value: string;\n  expiration?: number;\n  expiration_ttl?: number;\n  metadata?: object;\n  base64?: boolean;\n}\n\n${errors.join("\n")}`,
    );
  for (const entry of content) {
    if (!isKeyValue(entry)) continue;
    const message: Frame = { op: "kv.put", ns: ns.binding, key: entry.key, value: entry.value };
    if (entry.base64 === true) {
      message.value = Buffer.from(String(entry.value), "base64").toString("latin1");
      message.binary = true;
    }
    if (isSafeInteger(entry.expiration_ttl)) message.expirationTtl = entry.expiration_ttl;
    if (isSafeInteger(entry.expiration)) message.expiration = entry.expiration;
    if (entry.metadata !== undefined) message.metadata = JSON.stringify(entry.metadata);
    await store.rpc(message);
  }
  io.log("Success!");
}

// ---- R2 ----

/** An R2 bucket (a binding of the project) in the local store, as the object commands see it: the answers a Cloud bucket gives. */
export function localObjectTarget(store: LocalStore, app: string, bucket: string): ObjectTarget {
  return {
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
