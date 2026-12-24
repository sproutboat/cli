// Probed on Bun 1.3.14 and 1.4.5 (Linux): plain fetch moves on to the next resolved address after a refused connect, and
// `fetch("https://<address>:<port>/", { headers: { host }, tls: { serverName } })` pins an address with the name kept for
// Host, SNI and certificate verification. So no certificate is ever turned off here.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type ResolvedAddress = { address: string; family: number };

export type MultiFetchOptions = {
  /** Every A and AAAA address of a name, in the system's order. Injected by tests. */
  lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** The request itself. Injected by tests. */
  transport?: (url: string, init: BunFetchRequestInit) => Promise<Response>;
  now?: () => number;
  connectTimeoutMs?: number;
  totalTimeoutMs?: number;
  env?: Record<string, string | undefined>;
};

/** Every address failed, or the time cap ran out before one answered. `attempts` says how many were tried. */
export class MultiFetchError extends Error {
  constructor(
    message: string,
    readonly attempts: number,
  ) {
    super(message);
    this.name = "MultiFetchError";
  }
}

/**
 * The endpoint answered with a redirect. The CLI never follows one: a followed redirect would send the request, body
 * included, to wherever it points. `location` is only the scheme, host and port of the target, or a note when the answer
 * named none or an unreadable one.
 */
export class RedirectRefusedError extends Error {
  constructor(
    readonly endpoint: string,
    readonly status: number,
    readonly location: string,
  ) {
    super(
      `${endpoint} answered with a redirect (HTTP ${status}) to ${location}. The CLI does not follow redirects, so the request was not sent there. Check --api-url, SPROUTBOAT_API_URL or the profile's endpoint, and give the address the Cloud answers on itself`,
    );
    this.name = "RedirectRefusedError";
  }
}

/** Any 3xx but 304 (an answer to a conditional request, which the CLI never sends) is a redirect. */
function isRedirect(status: number): boolean {
  return status >= 300 && status < 400 && status !== 304;
}

/** Where a redirect points, reduced to scheme, host and port: never the raw header, which may carry a query or credentials. */
function redirectTarget(location: string | null, base: URL): string {
  if (location === null || location.trim() === "") return "no address";
  try {
    const target = new URL(location, base);
    if (target.host === "") return "an address that is not a web address";
    // The server wrote the host name: print only so much of it.
    const host = target.host.length > 80 ? `${target.host.slice(0, 80)}...` : target.host;
    return `${target.protocol}//${host}`;
  } catch {
    return "an unreadable address";
  }
}

async function refuseRedirect(response: Response, target: URL): Promise<Response> {
  if (!isRedirect(response.status)) return response;
  if (response.body) await response.body.cancel().catch(() => {});
  throw new RedirectRefusedError(
    target.origin,
    response.status,
    redirectTarget(response.headers.get("location"), target),
  );
}

/** The addresses a failed `fetchMulti` tried, or undefined when it never resolved any (a DNS failure). */
export function addressesTried(cause: unknown): number | undefined {
  return cause instanceof MultiFetchError ? cause.attempts : undefined;
}

const EDGE_REFUSED = "sb-edge-refused";
const RETRYABLE_READ = new Set([502, 503, 504]);
/** A read may be cut and sent again, so its connect has a deadline; a body request is never cut and resent. */
const CONNECT_TIMEOUT_MS = 5000;
const TOTAL_TIMEOUT_MS = 60_000;
/** The request never left the connect stage: refused, no route, a name failure, or a TLS handshake that failed. */
const SAFE_CODES = new Set([
  "ECONNREFUSED",
  "ConnectionRefused",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "EADDRNOTAVAIL",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPROTO",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
]);

type ReplayableBody = string | ArrayBuffer | ArrayBufferView<ArrayBuffer> | Blob | null | undefined;

function isReplayable(body: BunFetchRequestInit["body"]): body is ReplayableBody {
  return (
    body === undefined ||
    body === null ||
    body === String(body) ||
    body instanceof Blob ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  );
}

function isRead(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

/** The edge's own 503 carries `sb-edge-refused`, so any method may try another box. A bare 502 to 504 is safe only for a read. */
function retryable(response: Response, method: string): boolean {
  if (response.status === 503 && response.headers.has(EDGE_REFUSED)) return true;
  return isRead(method) && RETRYABLE_READ.has(response.status);
}

function codeOf(cause: unknown): string {
  if (!(cause instanceof Error) || !("code" in cause)) return "";
  const code = cause.code;
  return code === String(code) ? code : "";
}

/** True only when the request surely never reached a server, so sending it again cannot run anything twice. */
function neverReached(cause: unknown): boolean {
  const code = codeOf(cause);
  if (code !== "") return SAFE_CODES.has(code) || code.startsWith("ERR_TLS_") || code.startsWith("CERT_");
  const message = cause instanceof Error ? cause.message : "";
  return /ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EHOSTDOWN|ENOTFOUND|EAI_AGAIN|certificate|self[- ]signed|TLS handshake|SSL/i.test(
    message,
  );
}

function pinnedUrl(url: URL, address: string): string {
  const host = address.includes(":") ? `[${address}]` : address;
  const port = url.port === "" ? (url.protocol === "https:" ? "443" : "80") : url.port;
  return `${url.protocol}//${host}:${port}${url.pathname}${url.search}`;
}

/** `URL.hostname` keeps the brackets of an IPv6 literal; `net.isIP` and `serverName` do not want them. */
function bareHostname(hostname: string): string {
  const bracketed = /^\[(.*)\]$/.exec(hostname);
  return bracketed?.[1] ?? hostname;
}

/** Bun's fetch sends the request through a proxy when the environment names one; a pinned address would bypass it. */
function proxied(url: URL, env: Record<string, string | undefined>): boolean {
  const proxy = url.protocol === "https:" ? (env.HTTPS_PROXY ?? env.https_proxy) : (env.HTTP_PROXY ?? env.http_proxy);
  return proxy !== undefined && proxy !== "";
}

const abortError = () => new DOMException("the request was aborted", "AbortError");

async function request(
  transport: NonNullable<MultiFetchOptions["transport"]>,
  url: URL,
  address: string | undefined,
  init: BunFetchRequestInit,
  timeoutMs: number | undefined,
): Promise<Response> {
  const controller = timeoutMs === undefined ? undefined : new AbortController();
  const timer =
    controller === undefined ? undefined : setTimeout(() => controller.abort(), Math.max(0, timeoutMs ?? 0));
  let signal: AbortSignal | undefined = init.signal ?? undefined;
  if (controller !== undefined)
    signal = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
  try {
    // A redirect is answered to the caller as it is, never followed (fetchMulti refuses it).
    const request: BunFetchRequestInit = { ...init, redirect: "manual" };
    if (signal !== undefined) request.signal = signal;
    if (address === undefined) return await transport(url.toString(), request);
    const headers = new Headers(init.headers);
    headers.set("host", url.host);
    request.headers = headers;
    const name = bareHostname(url.hostname);
    if (url.protocol === "https:" && isIP(name) === 0) request.tls = { ...init.tls, serverName: name };
    return await transport(pinnedUrl(url, address), request);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function resolveAll(hostname: string, options: MultiFetchOptions): Promise<ResolvedAddress[]> {
  const addresses = await (options.lookup ?? ((name) => lookup(name, { all: true, verbatim: true })))(hostname);
  const seen = new Set<string>();
  return addresses.filter((entry) => {
    if (seen.has(entry.address)) return false;
    seen.add(entry.address);
    return true;
  });
}

/**
 * The API call at every address the name resolves to: one attempt per address, stopping at the first answer that is not
 * retryable. A GET or HEAD is cut at 5 s and may be sent again; a request with a body is never cut, and only a failure
 * that surely never reached a server is retried. A body is never sent twice. New attempts stop at 60 s.
 */
// A redirect is never followed: it throws a RedirectRefusedError.
export async function fetchMulti(
  url: string,
  init: BunFetchRequestInit = {},
  options: MultiFetchOptions = {},
): Promise<Response> {
  const target = new URL(url);
  const transport = options.transport ?? ((address, request) => fetch(address, request));
  const now = options.now ?? Date.now;
  const deadline = now() + (options.totalTimeoutMs ?? TOTAL_TIMEOUT_MS);
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const method = (init.method ?? "GET").toUpperCase();

  if (proxied(target, options.env ?? process.env))
    return refuseRedirect(await request(transport, target, undefined, init, undefined), target);

  const hostname = bareHostname(target.hostname);
  const replayable = isReplayable(init.body);
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await resolveAll(hostname, options);
  if (addresses.length === 0) throw new Error(`no address for ${hostname}`);

  let tried = 0;
  for (let index = 0; index < addresses.length; index += 1) {
    if (init.signal?.aborted) throw abortError();
    const left = deadline - now();
    if (left <= 0) break;
    tried += 1;
    const address = addresses[index]!.address;
    let response: Response;
    try {
      response = await request(
        transport,
        target,
        address,
        init,
        isRead(method) ? Math.min(connectTimeoutMs, left) : undefined,
      );
    } catch (error) {
      if (init.signal?.aborted) throw error;
      const safe = !replayable ? false : isRead(method) || neverReached(error);
      if (!safe) throw error;
      continue;
    }
    await refuseRedirect(response, target);
    if (!replayable || !retryable(response, method)) return response;
    const more = index + 1 < addresses.length && deadline - now() > 0 && !init.signal?.aborted;
    if (!more) return response;
    if (response.body) await response.body.cancel().catch(() => {});
  }
  if (init.signal?.aborted) throw abortError();
  throw new MultiFetchError(
    `could not connect to ${target.host} after ${tried} address${tried === 1 ? "" : "es"}`,
    tried,
  );
}
