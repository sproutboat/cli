/**
 * Shard `i` of `n` (1-based, `SMOKE_SHARD=i/n` in examples/smoke.ts) takes the names at positions i-1, i-1+n, ... of the list.
 * Every example costs about the same, so an index split balances the time without a weight list.
 */

export type Shard = { index: number; total: number };

/** "3/8" -> { index: 3, total: 8 }. Anything else, including an index outside 1..total, throws. */
export function parseShard(raw: string): Shard {
  const match = /^(\d+)\/(\d+)$/.exec(raw);
  const index = match ? Number(match[1]) : NaN;
  const total = match ? Number(match[2]) : NaN;
  if (!match || index < 1 || total < 1 || index > total) {
    throw new Error(`SMOKE_SHARD must look like "3/8" (shard 3 of 8, counted from 1), got "${raw}"`);
  }
  return { index, total };
}

export function shardOf<T>(names: readonly T[], { index, total }: Shard): T[] {
  return names.filter((_, position) => position % total === index - 1);
}

/** Throws unless the `total` shards together hold every name exactly once; each shard runs it before building anything. */
export function assertPartition(names: readonly string[], total: number): void {
  const seen = new Map<string, number>();
  for (let index = 1; index <= total; index++) {
    for (const name of shardOf(names, { index, total })) seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  const wrong = names.filter((name) => seen.get(name) !== 1);
  if (wrong.length > 0 || seen.size !== new Set(names).size) {
    throw new Error(
      `the ${total} shards do not run each example exactly once: ${wrong.join(", ") || "(unknown names)"}`,
    );
  }
}
