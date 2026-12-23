import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { emitLog } from "./log";

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type FetchPinnedOptions = {
  localPath?: string;
  urls: readonly string[];
  sha256: string;
  cachePath?: string;
  fetcher?: Fetcher;
  attempts?: number;
  backoffMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

class Permanent extends Error {}

/**
 * Return a build-time dependency's bytes only if they hash to the pinned sha256: the vendored file, then the download list.
 * The pin makes every source safe (a tampered vendored file included), so the list can only improve availability. A 5xx or
 * network error is retried with backoff; a 4xx or a hash mismatch moves on to the next source.
 */
export async function fetchPinned(options: FetchPinnedOptions): Promise<Buffer> {
  const sha256 = options.sha256.toLowerCase();
  const fetcher: Fetcher = options.fetcher ?? fetch;
  const attempts = Math.max(1, options.attempts ?? 3);
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  if (options.localPath && existsSync(options.localPath)) {
    const vendored = await readFile(options.localPath);
    if (sha256Hex(vendored) === sha256) return vendored;
    emitLog({
      kind: "warn",
      message: `fetchPinned: vendored ${options.localPath} does not match the pinned sha256, falling back to download`,
    });
  }
  if (options.cachePath && existsSync(options.cachePath)) {
    const cached = await readFile(options.cachePath);
    if (sha256Hex(cached) === sha256) return cached;
    await rm(options.cachePath, { force: true });
  }
  const failures: string[] = [];
  for (const url of options.urls) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep((options.backoffMs ?? 500) * 2 ** (attempt - 1));
      try {
        const response = await fetcher(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 60_000) });
        if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
        if (!response.ok) throw new Permanent(`HTTP ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        const got = sha256Hex(bytes);
        if (got !== sha256) throw new Permanent(`sha256 mismatch (expected ${sha256}, got ${got})`);
        if (options.cachePath) {
          await mkdir(dirname(options.cachePath), { recursive: true });
          const stage = `${options.cachePath}.${process.pid}.${randomUUID()}.tmp`;
          try {
            await writeFile(stage, bytes);
            await rename(stage, options.cachePath);
          } finally {
            await rm(stage, { force: true });
          }
        }
        return bytes;
      } catch (error) {
        failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
        if (error instanceof Permanent) break;
      }
    }
  }
  throw new Error(`could not download a verified copy (sha256 ${sha256}) from any source:\n  ${failures.join("\n  ")}`);
}
