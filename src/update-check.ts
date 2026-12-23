/** The newer-version check: asks npm at most once a day, never fails or blocks the command for more than a second.
 * Silent when up to date, offline, in CI, or when SPROUTBOAT_NO_UPDATE_CHECK is set. */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { configDirectory } from "./credentials";
import { isSafeInteger, isString, jsonObject, parseJsonValue } from "./json";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REGISTRY = "https://registry.npmjs.org/sproutboat/latest";

type Cache = { checkedAt: number; latest: string; notifiedAt?: number };

function parseCache(source: string): Cache | undefined {
  const record = jsonObject(parseJsonValue(source));
  if (!record || !isSafeInteger(record.checkedAt) || !isString(record.latest)) return undefined;
  const cache: Cache = { checkedAt: record.checkedAt, latest: record.latest };
  if (isSafeInteger(record.notifiedAt)) cache.notifiedAt = record.notifiedAt;
  return cache;
}

function cachePath(): string {
  return resolve(configDirectory(), "update-check.json");
}

async function readCache(): Promise<Cache | undefined> {
  try {
    return parseCache(await readFile(cachePath(), "utf8"));
  } catch {
    return undefined;
  }
}

/** Numeric x.y.z compare; a `-rc.K` (or any `-tag`) release candidate sorts before its release, and candidates by their number. */
export function isNewer(latest: string, current: string): boolean {
  const split = (v: string) => {
    const [numbers = "", pre] = v.split("-", 2);
    return { numbers: numbers.split(".").map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const [a, b] = [split(latest), split(current)];
  for (let i = 0; i < 3; i++) {
    if ((a.numbers[i] ?? 0) !== (b.numbers[i] ?? 0)) return (a.numbers[i] ?? 0) > (b.numbers[i] ?? 0);
  }
  if (a.pre === undefined) return b.pre !== undefined;
  if (b.pre === undefined) return false;
  return (Number.parseInt(a.pre.replace(/^\D+/, ""), 10) || 0) > (Number.parseInt(b.pre.replace(/^\D+/, ""), 10) || 0);
}

/** The release a version is, or is a candidate for: `0.79.0` for `0.79.0-rc.2`. */
export function releaseOf(version: string): string {
  return version.split("-", 1)[0] ?? version;
}

async function latestVersion(): Promise<string | undefined> {
  const cached = await readCache();
  if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) return cached.latest;

  try {
    const response = await fetch(REGISTRY, {
      signal: AbortSignal.timeout(1000),
      headers: { accept: "application/json" },
    });
    if (!response.ok) return undefined;
    const latest = jsonObject(parseJsonValue(await response.text()))?.version;
    if (!isString(latest)) return undefined;
    const next: Cache = { checkedAt: Date.now(), latest };
    if (cached?.notifiedAt !== undefined) next.notifiedAt = cached.notifiedAt;
    await writeFile(cachePath(), JSON.stringify(next)).catch(() => {});
    return latest;
  } catch {
    /* offline / slow / DNS: skip silently */
  }
  return undefined;
}

let outdated: Promise<string | undefined> | undefined;

/** The newer version on npm, or undefined when current, offline, in CI or opted out. Asked once per process. */
export function outdatedVersion(current: string): Promise<string | undefined> {
  outdated ??= (async () => {
    if (process.env.SPROUTBOAT_NO_UPDATE_CHECK || process.env.CI) return undefined;
    const latest = await latestVersion();
    return latest && isNewer(latest, current) ? latest : undefined;
  })();
  return outdated;
}

/** When the update notice was last shown on this machine. */
export async function noticeShownAt(): Promise<number | undefined> {
  return (await readCache())?.notifiedAt;
}

export async function markNoticeShown(at: number): Promise<void> {
  const cached = await readCache();
  if (cached) await writeFile(cachePath(), JSON.stringify({ ...cached, notifiedAt: at })).catch(() => {});
}

const EPHEMERAL_RUNNERS: ReadonlyArray<readonly [string, string]> = [
  ["/_npx/", "npx"],
  ["/bunx-", "bunx"],
  ["/pnpm/dlx/", "pnpm dlx"],
  ["/dlx-", "yarn dlx"],
];

const GLOBAL_INSTALLS: ReadonlyArray<readonly [string, string]> = [
  ["/lib/node_modules/sproutboat/", "npm i -g sproutboat@latest"],
  ["/.bun/install/global/", "bun add -g sproutboat@latest"],
  ["/pnpm/global/", "pnpm add -g sproutboat@latest"],
  ["/yarn/global/", "yarn global add sproutboat@latest"],
];

/**
 * What to run to update, from where the native binary lives. The path says where it came from: npm_config_user_agent is
 * also set under `npm run`, and the node_modules/.bin launcher is gone once the launcher has spawned the binary.
 */
export function updateHint(executable: string): string {
  const path = executable.replaceAll("\\", "/");
  for (const [marker, runner] of EPHEMERAL_RUNNERS) if (path.includes(marker)) return `${runner} sproutboat@latest`;
  for (const [marker, command] of GLOBAL_INSTALLS) if (path.includes(marker)) return command;
  if (path.includes("/node_modules/")) return "bump the sproutboat dependency";
  return "install the latest the way you installed it";
}
