/**
 * `r2 object get | put | delete <bucket>/<key>`, with Wrangler's flags: local dev storage unless `--remote`. On a Cloud
 * `<bucket>` is a binding name and the object lives in the app's own bucket on its host.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { authHeaders, cannotReach, CloudError, explainApiFailure, parseBody } from "./cloud";
import { dataErrorMessage } from "./data-errors";
import { isString } from "./json";
import { fetchMulti } from "./multi-fetch";
import { unknownArguments } from "./wrangler-output";

const WHERE = "[--local | --remote] [--persist-to <dir>]";
export const GET_USAGE = `r2 object get <bucket>/<key> [--file <path> | --pipe] ${WHERE}`;
export const PUT_USAGE = `r2 object put <bucket>/<key> (--file <path> | --pipe) [--content-type <type>] [--cache-control <v>] [--content-disposition <v>] [--content-encoding <v>] [--content-language <v>] [--expires <date>] ${WHERE}`;
export const DELETE_USAGE = `r2 object delete <bucket>/<key> ${WHERE}`;
/** What one object may be through the Cloud API (a PUT is refused over it before any host is called). */
export const OBJECT_MAX_BYTES = 64 * 1024 * 1024;
export const KEY_MAX_BYTES = 1024;

export class R2UsageError extends Error {
  constructor(
    message: string,
    readonly usage: string,
    /** Wrangler exits 1 for a bad argument. */
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export type ObjectFlags = {
  file?: string;
  pipe: boolean;
  contentType?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  cacheControl?: string;
  expires?: string;
  account?: string;
  /** `--remote`: the Cloud's bucket. Without it, local dev storage. */
  remote?: boolean;
  /** `--persist-to <dir>`: the local state directory, in place of .sproutboat/dev. */
  persistTo?: string;
};

export type ObjectPath = { bucket: string; key: string };

/** The rules the Cloud applies to a key (docs/host-data.md, "R2 keys"), so a bad one is refused here with a reason instead
 * of a 400: 1 to 1024 bytes of UTF-8, no control character, no backslash, no empty, `.` or `..` segment. */
export function keyProblem(key: string): string | undefined {
  if (key.length === 0) return "the key is empty";
  try {
    encodeURIComponent(key); // throws on a lone surrogate, which has no UTF-8 form
  } catch {
    return "the key is not valid UTF-8";
  }
  const bytes = new TextEncoder().encode(key).length;
  if (bytes > KEY_MAX_BYTES) return `the key is ${bytes} bytes; at most ${KEY_MAX_BYTES}`;
  for (let at = 0; at < key.length; at += 1) {
    const code = key.charCodeAt(at);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f))
      return `the key has a control character (U+${code.toString(16).toUpperCase().padStart(4, "0")}) at position ${at + 1}`;
    if (code === 0x5c) return "the key has a backslash; use / between folders";
  }
  const segments = key.split("/");
  if (segments.some((part) => part === "")) return 'the key has an empty segment: no leading, trailing or doubled "/"';
  const dots = segments.find((part) => part === "." || part === "..");
  if (dots) return `the key has a "${dots}" segment; a key is a name, not a path`;
  return undefined;
}

export function parseObjectPath(path: string | undefined, usage: string): ObjectPath {
  const slash = path?.indexOf("/") ?? -1;
  if (path === undefined || slash <= 0)
    throw new R2UsageError(`The object path must be in the form of {bucket}/{key} you provided ${path}`, usage);
  const key = path.slice(slash + 1);
  const problem = keyProblem(key);
  if (problem)
    throw new R2UsageError(
      `${path.slice(0, slash)}/${key.length > 60 ? `${key.slice(0, 57)}...` : key}: ${problem}`,
      usage,
    );
  return { bucket: path.slice(0, slash), key };
}

export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  max: number,
  tooLong: () => Error,
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > max) throw tooLong();
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export function parseObjectArgs(args: readonly string[], usage: string) {
  const flags: ObjectFlags = { pipe: false, remote: false };
  let local = false;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    const inline = equals > 0 ? arg.slice(equals + 1) : undefined;
    const value = () => {
      const next = inline ?? args[(index += 1)];
      if (next === undefined || (inline === undefined && next.startsWith("--")))
        throw new R2UsageError(`Not enough arguments following: ${name.replace(/^-+/, "")}`, usage);
      return next;
    };
    switch (name) {
      case "--file":
      case "-f":
        flags.file = value();
        break;
      case "--pipe":
      case "-p":
        flags.pipe = true;
        break;
      case "--content-type":
      case "--ct":
        flags.contentType = value();
        break;
      case "--content-disposition":
      case "--cd":
        flags.contentDisposition = value();
        break;
      case "--content-encoding":
      case "--ce":
        flags.contentEncoding = value();
        break;
      case "--content-language":
      case "--cl":
        flags.contentLanguage = value();
        break;
      case "--cache-control":
      case "--cc":
        flags.cacheControl = value();
        break;
      case "--expires":
        flags.expires = value();
        break;
      case "--account":
        flags.account = value();
        break;
      case "--remote":
        flags.remote = true;
        break;
      case "--local":
        local = true;
        break;
      case "--persist-to":
        flags.persistTo = value();
        break;
      case "--force":
      case "-y":
        break;
      case "--jurisdiction":
      case "-J":
      case "--storage-class":
      case "-s":
        throw new R2UsageError(`${name} is not supported`, usage);
      default:
        if (arg.startsWith("-")) throw new R2UsageError(unknownArguments([name]), usage);
        positional.push(arg);
    }
  }
  if (flags.file !== undefined && flags.pipe)
    throw new R2UsageError("Arguments file and pipe are mutually exclusive", usage);
  if (local && flags.remote) throw new R2UsageError("Arguments remote and local are mutually exclusive", usage);
  if (flags.persistTo !== undefined && flags.remote)
    throw new R2UsageError("--persist-to is for local storage; drop --remote", usage);
  return { positional, flags };
}

/** The object metadata headers a PUT carries; `x-object-cache-control` is the object's Cache-Control (docs/host-data.md). */
export type ObjectHeaders = {
  "content-type"?: string;
  "content-disposition"?: string;
  "content-encoding"?: string;
  "content-language"?: string;
  "x-object-cache-control"?: string;
  expires?: string;
};

export function metadataHeaders(flags: ObjectFlags, fileType: string | undefined): ObjectHeaders {
  const headers: ObjectHeaders = {};
  const type = flags.contentType ?? fileType;
  if (type) headers["content-type"] = type;
  if (flags.contentDisposition) headers["content-disposition"] = flags.contentDisposition;
  if (flags.contentEncoding) headers["content-encoding"] = flags.contentEncoding;
  if (flags.contentLanguage) headers["content-language"] = flags.contentLanguage;
  if (flags.cacheControl) headers["x-object-cache-control"] = flags.cacheControl;
  if (flags.expires) {
    const time = Date.parse(flags.expires);
    if (Number.isNaN(time)) throw new R2UsageError(`--expires: "${flags.expires}" is not a date`, PUT_USAGE);
    headers.expires = new Date(time).toUTCString();
  }
  return headers;
}

/** `log` is a line on stdout, as Wrangler's logger writes it; `stdout` takes an object's bytes. */
export type ObjectIo = {
  log(line: string): void;
  stdout: { write(bytes: Uint8Array): void };
};

export type ObjectTarget = {
  bucket: string;
  app: string;
  request(
    method: "GET" | "PUT" | "DELETE",
    key: string,
    init?: { body?: Uint8Array<ArrayBuffer>; headers?: ObjectHeaders },
  ): Promise<Response>;
};

async function explain(target: ObjectTarget, response: Response, method: string, key: string): Promise<never> {
  const text = await response.text().catch(() => "");
  const body = parseBody(text);
  const message = dataErrorMessage(
    { status: response.status, body, headers: response.headers },
    { project: target.app, product: "R2", noun: "bucket", name: target.bucket, write: method !== "GET" },
  );
  if (message) throw new CloudError(message);
  if (response.status === 404) {
    if (isString(body?.error) && /no such app/i.test(body.error))
      throw new CloudError(`${target.app} is not deployed yet, so it has no bucket: run \`sproutboat deploy\` first`);
    throw new CloudError(`${key}: not found`);
  }
  throw new CloudError(explainApiFailure(response.status, text, false));
}

/** The object's own type: the `x-object-content-type` header, present only when one was stored (`content-type` is always octet-stream). */
export function storedContentType(headers: Headers): string | undefined {
  return headers.get("x-object-content-type") ?? undefined;
}

export async function getObject(
  target: ObjectTarget,
  key: string,
  flags: ObjectFlags,
  io: ObjectIo,
  cwd: string,
): Promise<void> {
  if (flags.file !== undefined && flags.pipe)
    throw new R2UsageError("Arguments file and pipe are mutually exclusive", GET_USAGE);
  if (!flags.pipe) io.log(`Downloading "${key}" from "${target.bucket}".`);
  const response = await target.request("GET", key);
  if (!response.ok) return explain(target, response, "GET", key);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (flags.pipe) {
    io.stdout.write(bytes);
    return;
  }
  // Unlike Wrangler, the file is only created once the object is found, so a missing key leaves nothing behind.
  const path = resolve(cwd, flags.file ?? key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  io.log("Download complete.");
}

export async function putObject(
  target: ObjectTarget,
  key: string,
  flags: ObjectFlags,
  io: ObjectIo,
  cwd: string,
  readStdin: () => Promise<Uint8Array<ArrayBuffer>>,
): Promise<void> {
  if (flags.file !== undefined && flags.pipe)
    throw new R2UsageError("Arguments file and pipe are mutually exclusive", PUT_USAGE);
  if (flags.file === undefined && !flags.pipe)
    throw new R2UsageError("Either the --file or --pipe options are required.", PUT_USAGE);
  let bytes: Uint8Array<ArrayBuffer>;
  let fileType: string | undefined;
  if (flags.file !== undefined) {
    const path = resolve(cwd, flags.file);
    if (!existsSync(path) || !statSync(path).isFile()) throw new CloudError(`The file "${flags.file}" does not exist.`);
    if (statSync(path).size > OBJECT_MAX_BYTES)
      throw new CloudError(
        `${flags.file} is larger than ${OBJECT_MAX_BYTES / 1024 / 1024} MiB, the most an object can be`,
      );
    bytes = new Uint8Array(readFileSync(path));
    fileType = Bun.file(path).type.split(";")[0];
    if (fileType === "application/octet-stream") fileType = undefined;
  } else {
    bytes = await readStdin();
    if (bytes.byteLength > OBJECT_MAX_BYTES)
      throw new CloudError(
        `the piped object is larger than ${OBJECT_MAX_BYTES / 1024 / 1024} MiB, the most an object can be`,
      );
  }
  const headers = metadataHeaders(flags, fileType);
  io.log(`Creating object "${key}" in bucket "${target.bucket}".`);
  const response = await target.request("PUT", key, { body: bytes, headers });
  if (!response.ok) return explain(target, response, "PUT", key);
  await response.body?.cancel();
  io.log("Upload complete.");
}

export async function deleteObject(target: ObjectTarget, key: string, io: ObjectIo): Promise<void> {
  io.log(`Deleting object "${key}" from bucket "${target.bucket}".`);
  const response = await target.request("DELETE", key);
  if (!response.ok) return explain(target, response, "DELETE", key);
  await response.body?.cancel();
  io.log("Delete complete.");
}

/**
 * A Cloud app's bucket, with the key's slashes kept. A key never holds a dot segment, a backslash or a control character
 * (checked before this), so `encodeURIComponent` never writes the `%2e`, `%2f` or `%5c` the Cloud refuses. The body is whole
 * bytes, so the request always carries `content-length`. A GET is not decompressed: the bytes written are the bytes stored.
 */
export function cloudTarget(apiUrl: string, token: string, app: string, bucket: string): ObjectTarget {
  return {
    bucket,
    app,
    request: async (method, key, init = {}) => {
      const headers = new Headers({ ...authHeaders(token), ...init.headers });
      if (init.body !== undefined) headers.set("content-length", String(init.body.byteLength));
      const path = key.split("/").map(encodeURIComponent).join("/");
      try {
        return await fetchMulti(`${apiUrl}/v1/apps/${app}/r2/${encodeURIComponent(bucket)}/objects/${path}`, {
          method,
          headers,
          body: init.body,
          decompress: false,
        });
      } catch (error) {
        throw cannotReach(apiUrl, error);
      }
    },
  };
}
