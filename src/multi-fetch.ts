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

/** The addresses a failed `fetchMulti` tried, or undefined when it never resolved any (a DNS failure). */
export function addressesTried(cause: unknown): number | undefined {
  return cause instanceof MultiFetchError ? cause.attempts : undefined;
}

const EDGE_REFUSED = "sb-edge-refused";
const RETRYABLE_READ = new Set([502, 503, 504]);
/** A refused connect or a handshake that never finishes is worth another address (A). */
const CONNECT_TIMEOUT_MS = 5000;
const TOTAL_TIMEOUT_MS = 60_000;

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

/** The edge's own 503 carries `sb-edge-refused`, so any method may try another box. A bare 502 to 504 is safe only for a read. */
function retryable(response: Response, method: string): boolean {
  if (response.status === 503 && response.headers.has(EDGE_REFUSED)) return true;
  return (method === "GET" || method === "HEAD") && RETRYABLE_READ.has(response.status);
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

const abortError = () => new DOMException("the request was aborted", "AbortError");

async function attempt(
  transport: NonNullable<MultiFetchOptions["transport"]>,
  url: URL,
  address: string | undefined,
  init: BunFetchRequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const caller = init.signal;
  const abort = () => controller.abort();
  if (caller?.aborted) controller.abort();
  else caller?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    if (address === undefined) return await transport(url.toString(), { ...init, signal: controller.signal });
    const headers = new Headers(init.headers);
    headers.set("host", url.host);
    const request: BunFetchRequestInit = { ...init, headers, signal: controller.signal };
    const name = bareHostname(url.hostname);
    if (url.protocol === "https:" && isIP(name) === 0) request.tls = { ...init.tls, serverName: name };
    return await transport(pinnedUrl(url, address), request);
  } finally {
    clearTimeout(timer);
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
 * retryable. A refusal, reset, 5 s connect timeout, TLS failure or `503 sb-edge-refused` moves on for any method; a bare
 * 502, 503 or 504 does for GET and HEAD. A body that cannot be sent twice is sent once, to the name. The cap is 60 s.
 */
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

  if (!isReplayable(init.body)) return attempt(transport, target, undefined, init, connectTimeoutMs);

  const hostname = bareHostname(target.hostname);
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await resolveAll(hostname, options);
  if (addresses.length === 0) throw new Error(`no address for ${hostname}`);

  let tried = 0;
  for (let index = 0; index < addresses.length; index += 1) {
    if (init.signal?.aborted) throw abortError();
    const remaining = deadline - now();
    if (remaining <= 0) break;
    tried += 1;
    let response: Response;
    try {
      response = await attempt(
        transport,
        target,
        addresses[index]!.address,
        init,
        Math.min(connectTimeoutMs, remaining),
      );
    } catch (error) {
      if (init.signal?.aborted) throw error;
      continue;
    }
    if (!retryable(response, method)) return response;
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
