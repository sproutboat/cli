import { describe, expect, test } from "bun:test";
import { assertPartition, parseShard, shardOf } from "./shard";

const names = Array.from({ length: 31 }, (_, i) => `example-${i}`);

describe("example shards", () => {
  test("parses i/n and rejects everything else", () => {
    expect(parseShard("3/8")).toEqual({ index: 3, total: 8 });
    for (const bad of ["", "3", "0/8", "9/8", "3/0", "a/b", "3/8/1", "-1/8", "1.5/8"]) {
      expect(() => parseShard(bad), bad).toThrow(/SMOKE_SHARD/);
    }
  });

  test("n shards together hold every example exactly once, for any n", () => {
    for (let total = 1; total <= 40; total++) {
      expect(() => assertPartition(names, total), `n=${total}`).not.toThrow();
      const all = Array.from({ length: total }, (_, i) => shardOf(names, { index: i + 1, total })).flat();
      expect([...all].sort()).toEqual([...names].sort());
    }
  });

  test("8 shards of 31 examples hold 4 each and 3 for the last", () => {
    const sizes = Array.from({ length: 8 }, (_, i) => shardOf(names, { index: i + 1, total: 8 }).length);
    expect(sizes).toEqual([4, 4, 4, 4, 4, 4, 4, 3]);
  });

  test("a duplicated name in the list is caught", () => {
    expect(() => assertPartition(["a", "b", "a"], 2)).toThrow(/exactly once/);
  });
});
