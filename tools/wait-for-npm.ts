// Release step: `bun tools/wait-for-npm.ts [--once] [--timeout-minutes N] [--interval-seconds N] <name@version>...` returns when npm serves
// every exact version (registry.npmjs.org/<name>/<version> answers 200), or fails naming the missing ones after the timeout.
// `--not-latest`: then fail if a `latest` dist-tag is one of them. `--once`: look a single time and exit 0, to dry-run a never published version.

export type DistTags = { latest?: string; next?: string };

export type Fetch = (url: string, init?: RequestInit) => Promise<{ status: number; json?: () => Promise<DistTags> }>;

export type WaitOptions = {
  specs: string[];
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  intervalMs?: number;
  log?: (line: string) => void;
  /** After the lookups, fail if `latest` is one of the specs: a candidate never moves it. */
  notLatest?: boolean;
};

/** `@scope/name@1.2.3` -> the registry URL of that package's dist-tags. */
export function distTagsUrl(spec: string): string {
  const at = spec.lastIndexOf("@");
  return `https://registry.npmjs.org/-/package/${spec.slice(0, at).replace("/", "%2f")}/dist-tags`;
}

/** The specs whose version is the `latest` dist-tag right now. A package npm does not know has no latest; any other unreadable answer is an error, as this is a safety check. */
export async function latestIsOneOf(specs: string[], fetchFn: Fetch): Promise<string[]> {
  const hits: string[] = [];
  // A candidate release also waits for packages it does not publish: an unchanged @sproutboat/dev is rightly latest.
  for (const spec of specs.filter((s) => s.includes("-rc."))) {
    const response = await fetchFn(distTagsUrl(spec), {
      headers: { "cache-control": "no-cache", accept: "application/json" },
    });
    if (response.status === 404) continue;
    if (response.status !== 200 || !response.json)
      throw new Error(`could not read the dist-tags of ${spec} (HTTP ${response.status})`);
    const tags = await response.json();
    if (tags.latest === spec.slice(spec.lastIndexOf("@") + 1)) hits.push(spec);
  }
  return hits;
}

/** `@scope/name@1.2.3` -> the registry URL of that exact version. */
export function versionUrl(spec: string): string {
  const at = spec.lastIndexOf("@");
  if (at <= 0 || at === spec.length - 1) throw new Error(`"${spec}" is not name@version`);
  return `https://registry.npmjs.org/${spec.slice(0, at)}/${spec.slice(at + 1)}`;
}

/** One lookup. A network error counts as "not yet": the registry is the thing being waited for. */
export async function isServed(spec: string, fetchFn: Fetch): Promise<boolean> {
  try {
    const response = await fetchFn(versionUrl(spec), {
      headers: { "cache-control": "no-cache", accept: "application/json" },
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

/** Resolves with the specs that are served after one look, or all of them once they are; throws with the missing ones on timeout. */
export async function waitForNpm(options: WaitOptions & { once?: boolean }): Promise<string[]> {
  const served = await waitForServed(options);
  if (options.notLatest) {
    const fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
    const hits = await latestIsOneOf(options.specs, fetchFn);
    if (hits.length > 0)
      throw new Error(
        `npm has ${hits.join(", ")} as latest, and a candidate must never be: move latest back with npm dist-tag add NAME@PREVIOUS latest`,
      );
    (options.log ?? console.log)(`latest is not ${options.specs.filter((s) => s.includes("-rc.")).join(", ")}`);
  }
  return served;
}

async function waitForServed(options: WaitOptions & { once?: boolean }): Promise<string[]> {
  const fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  const sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
  const now = options.now ?? Date.now;
  const log = options.log ?? console.log;
  const timeoutMs = options.timeoutMs ?? 45 * 60_000;
  const intervalMs = options.intervalMs ?? 30_000;
  const started = now();
  let missing = [...options.specs];
  const served: string[] = [];
  for (let attempt = 1; ; attempt++) {
    const results = await Promise.all(missing.map(async (spec) => [spec, await isServed(spec, fetchFn)] as const));
    const elapsed = Math.round((now() - started) / 1000);
    for (const [spec, ok] of results) {
      if (!ok) continue;
      served.push(spec);
      log(`served   ${spec} (after ${elapsed} s)`);
    }
    missing = results.filter(([, ok]) => !ok).map(([spec]) => spec);
    if (missing.length === 0 || options.once) {
      for (const spec of missing) log(`missing  ${spec}`);
      return served;
    }
    if (now() - started + intervalMs > timeoutMs)
      throw new Error(
        `npm still does not serve ${missing.join(", ")} after ${elapsed} s (${attempt} lookups). A version that npm accepted ` +
          `can take 20 minutes or more to appear: re-run this workflow, it skips what is already published.`,
      );
    log(`waiting  ${missing.join(", ")} (${elapsed} s, lookup ${attempt})`);
    await sleep(intervalMs);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const specs: string[] = [];
  let once = false;
  let notLatest = false;
  let timeoutMinutes = 45;
  let intervalSeconds = 30;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--once") once = true;
    else if (arg === "--not-latest") notLatest = true;
    else if (arg === "--timeout-minutes") timeoutMinutes = Number(args[++i]);
    else if (arg === "--interval-seconds") intervalSeconds = Number(args[++i]);
    else specs.push(arg);
  }
  if (specs.length === 0 || !(timeoutMinutes > 0) || !(intervalSeconds > 0)) {
    console.error(
      "usage: bun tools/wait-for-npm.ts [--once] [--not-latest] [--timeout-minutes N] [--interval-seconds N] <name@version>...",
    );
    process.exit(2);
  }
  try {
    await waitForNpm({
      specs,
      once,
      notLatest,
      timeoutMs: timeoutMinutes * 60_000,
      intervalMs: intervalSeconds * 1000,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
