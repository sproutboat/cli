// Splits `bun test` across parallel CI jobs, listing files as `bun test` collects them (with bunfig.toml's
// `templates/**` ignore) and balancing by checked-in timings or a file-size estimate. `--verify` asserts the
// shards together are exactly the full list, with no duplicate and no missing file.
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEFAULT_TIMINGS = fileURLToPath(new URL("test-shard-timings.json", import.meta.url));

/** Extensions and suffixes `bun test` matches, plus bunfig.toml's pathIgnorePatterns. */
const TEST_PATTERNS = ["test", "spec"].flatMap((kind) =>
  ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].flatMap((ext) => [
    `**/*.${kind}.${ext}`,
    `**/*_${kind}.${ext}`,
  ]),
);
const IGNORED_TOP_LEVEL = ["templates"];
const IGNORED_SEGMENTS = ["node_modules", ".git", ".sproutboat-packages"];

/** Every test file `bun test` would collect, as sorted repo-relative paths. */
export function listTestFiles(root = ROOT): string[] {
  const files = new Set<string>();
  for (const pattern of TEST_PATTERNS) {
    for (const file of new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true, dot: false })) {
      const path = file.replaceAll("\\", "/");
      const segments = path.split("/");
      if (IGNORED_TOP_LEVEL.includes(segments[0]) || segments.some((s) => IGNORED_SEGMENTS.includes(s))) continue;
      files.add(path);
    }
  }
  return [...files].sort();
}

interface TimingsFile {
  version?: number;
  files?: Record<string, number>;
}

/** path -> measured milliseconds, as written by `bun test --update-timings`. */
export function loadTimings(path = DEFAULT_TIMINGS) {
  try {
    // SAFETY: scripts/test-shard-timings.json is checked in by this repository and maps each test path to measured milliseconds.
    const parsed = JSON.parse(readFileSync(path, "utf8")) as TimingsFile;
    const files = parsed.files ?? {};
    const out: Record<string, number> = {};
    for (const [file, ms] of Object.entries(files)) {
      if (Number.isFinite(ms) && ms >= 0) out[file] = ms;
    }
    return out;
  } catch {
    const out: Record<string, number> = {};
    return out;
  }
}

/**
 * Stable longest-processing-time split: heaviest file first, each to the
 * least loaded shard (lowest index on ties). The result lists each shard's
 * files sorted, so a shard's command line is deterministic.
 */
export function planShards(files: string[], shardCount: number, weight: (file: string) => number): string[][] {
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new Error(`invalid shard count: ${shardCount}`);
  const shards: string[][] = Array.from({ length: shardCount }, () => []);
  const loads = Array.from({ length: shardCount }, () => 0);
  const ordered = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const file of ordered) {
    let target = 0;
    for (let i = 1; i < shardCount; i++) {
      if (loads[i] < loads[target]) target = i;
    }
    shards[target].push(file);
    loads[target] += weight(file);
  }
  return shards.map((shard) => shard.sort());
}

/** Estimated milliseconds per test file: measured when available, else proportional to file size. */
export function makeWeights(root: string, files: string[], timings: Record<string, number>): (file: string) => number {
  const sizes = new Map<string, number>();
  let timedBytes = 0;
  let timedMs = 0;
  for (const file of files) {
    const size = statSync(`${root}/${file}`).size;
    sizes.set(file, size);
    const ms = timings[file];
    if (ms !== undefined && ms > 0) {
      timedBytes += size;
      timedMs += ms;
    }
  }
  const bytesPerMs = timedBytes > 0 && timedMs > 0 ? timedBytes / timedMs : 1024;
  return (file) => {
    const ms = timings[file];
    if (ms !== undefined && ms > 0) return ms;
    return Math.max(1, Math.round((sizes.get(file) ?? 0) / bytesPerMs));
  };
}

export function plan(root: string, shardCount: number, timingsPath = DEFAULT_TIMINGS) {
  const files = listTestFiles(root);
  const timings = loadTimings(timingsPath);
  const weight = makeWeights(root, files, timings);
  const shards = planShards(files, shardCount, weight);
  const loads = shards.map((shard) => shard.reduce((sum, file) => sum + weight(file), 0));
  return { files, shards, loads, weight };
}

function verifyPartition(root: string, shardCount: number, timingsPath: string): void {
  const { files, shards, loads } = plan(root, shardCount, timingsPath);
  const union = shards.flat();
  const duplicates = union.length - new Set(union).size;
  const all = new Set(files);
  const missing = [...all].filter((file) => !union.includes(file));
  const extra = union.filter((file) => !all.has(file));
  if (duplicates > 0 || missing.length > 0 || extra.length > 0) {
    console.error(
      `test shards are not a partition: ${files.length} test files, ${union.length} assigned, ${duplicates} duplicate, ${missing.length} missing, ${extra.length} unexpected`,
    );
    if (missing.length > 0) console.error(`missing: ${missing.join(", ")}`);
    if (extra.length > 0) console.error(`unexpected: ${extra.join(", ")}`);
    process.exit(1);
  }
  console.log(`test-shard: ${files.length} test files across ${shardCount} shards, no duplicates or missing files`);
  shards.forEach((shard, index) => {
    console.log(`  shard ${index + 1}/${shardCount}: ${shard.length} files, estimated ${Math.round(loads[index])} ms`);
  });
}

interface Options {
  verify: boolean;
  shardIndex?: number;
  shardTotal?: number;
  shards?: number;
  timings: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { verify: false, timings: DEFAULT_TIMINGS };
  for (const arg of argv) {
    if (arg === "--verify") options.verify = true;
    else if (arg.startsWith("--shards=")) options.shards = Number(arg.slice("--shards=".length));
    else if (arg.startsWith("--timings=")) options.timings = arg.slice("--timings=".length);
    else if (arg.startsWith("--shard=")) {
      const match = /^(\d+)\/(\d+)$/.exec(arg.slice("--shard=".length));
      if (!match) throw new Error(`--shard expects i/n, got ${arg}`);
      options.shardIndex = Number(match[1]);
      options.shardTotal = Number(match[2]);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  if (options.verify) {
    const shards = options.shards ?? options.shardTotal;
    if (!shards) throw new Error("--verify needs --shards=n");
    verifyPartition(ROOT, shards, options.timings);
  } else {
    const index = options.shardIndex;
    const total = options.shardTotal;
    if (!index || !total || index < 1 || index > total) throw new Error("expected --shard=i/n with 1 <= i <= n");
    const { shards, loads, files } = plan(ROOT, total, options.timings);
    const selected = shards[index - 1];
    if (selected.length === 0) throw new Error(`shard ${index}/${total} has no test files (of ${files.length})`);
    console.log(
      `test-shard: shard ${index}/${total}, ${selected.length} of ${files.length} files, estimated ${Math.round(loads[index - 1])} ms`,
    );
    const result = Bun.spawnSync(["bun", "test", ...selected.map((file) => `./${file}`)], {
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exit(result.exitCode ?? 1);
  }
}
