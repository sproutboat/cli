import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { objectStore, pruneObjects } from "./object-store";

let base: string;
let root: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "sb-objects-"));
  root = join(base, "objects");
});
afterEach(() => rm(base, { recursive: true, force: true }));

const bytes = (length: number, fill = 7) => new Uint8Array(length).fill(fill);
const usedAt = (key: string, minutesAgo: number, now = Date.now()) => {
  const at = new Date(now - minutesAgo * 60_000);
  return utimes(join(root, key), at, at);
};

test("an object comes back as it was stored, and an unknown key is null", async () => {
  const store = objectStore(root);
  expect(await store.get("a")).toBeNull();
  await store.put("a", bytes(100));
  expect(Buffer.from((await store.get("a"))!).equals(Buffer.from(bytes(100)))).toBe(true);
  expect(await readdir(root)).toEqual(["a"]);
});

test("a damaged, cut or empty object is removed and never returned", async () => {
  const store = objectStore(root);
  for (const damage of [
    (file: Buffer) => file.fill(1, file.length - 1),
    (file: Buffer) => file.subarray(0, file.length - 10),
    () => Buffer.alloc(0),
  ]) {
    await store.put("a", bytes(100));
    await writeFile(join(root, "a"), damage(await readFile(join(root, "a"))));
    expect(await store.get("a")).toBeNull();
    expect(existsSync(join(root, "a"))).toBe(false);
  }
});

test("a whole object under another object's name is not returned", async () => {
  const store = objectStore(root);
  await store.put("b", bytes(100));
  await writeFile(join(root, "a"), await readFile(join(root, "b")));
  expect(await store.get("a")).toBeNull();
  expect(await store.get("b")).not.toBeNull();
});

test("something in the store that cannot be removed fails neither a read nor a clean-up", async () => {
  const store = objectStore(root);
  await store.put("a", bytes(100));
  await mkdir(join(root, "folder/inner"), { recursive: true });
  expect(await pruneObjects(root, 0)).toBe(1);
  expect(await readdir(root)).toEqual(["folder"]);
  await writeFile(join(root, "damaged"), "x".repeat(100));
  await chmod(root, 0o500);
  try {
    expect(await store.get("damaged")).toBeNull();
  } finally {
    await chmod(root, 0o700);
  }
});

test("what a killed build was writing is never an object, and goes once it is old", async () => {
  const store = objectStore(root);
  await store.put("a", bytes(10));
  await writeFile(join(root, ".partial-old"), "half");
  await writeFile(join(root, ".partial-new"), "half");
  await usedAt(".partial-old", 120);
  expect(await pruneObjects(root, 1000)).toBe(0);
  expect((await readdir(root)).sort()).toEqual([".partial-new", "a"]);
});

test("pruneObjects drops the objects used longest ago, and a read counts as use", async () => {
  const store = objectStore(root);
  for (const [at, key] of ["a", "b", "c", "d"].entries()) {
    await store.put(key, bytes(68)); // 100 bytes with its digest
    await usedAt(key, 40 - at * 10);
  }
  await store.get("a");
  expect(await pruneObjects(root, 200)).toBe(2);
  expect((await readdir(root)).sort()).toEqual(["a", "d"]);
  expect(existsSync(`${root}.lock`)).toBe(false);
});

test("one clean-up at a time; the lock of a killed one goes once it is old", async () => {
  await objectStore(root).put("a", bytes(100));
  await mkdir(`${root}.lock`);
  expect(await pruneObjects(root, 0)).toBe(0);
  expect(existsSync(`${root}.lock`)).toBe(true);
  // a clean-up 20 minutes from now finds it too old, removes it, and the next one runs
  expect(await pruneObjects(root, 0, Date.now() + 20 * 60_000)).toBe(0);
  expect(await pruneObjects(root, 0)).toBe(1);
  expect(await readdir(root)).toEqual([]);
});

test("a clean-up of a store that is not there does nothing", async () => {
  expect(await pruneObjects(root, 0)).toBe(0);
});

test("builds that read, write and clean at the same time only ever see whole objects", async () => {
  const other = objectStore(root);
  const build = async (store: ReturnType<typeof objectStore>) => {
    for (let round = 0; round < 40; round++) {
      const key = `k${round % 5}`;
      const found = await store.get(key);
      if (found === null) await store.put(key, bytes(5000, round % 5));
      else expect(found.length === 5000 && found.every((byte) => byte === round % 5)).toBe(true);
      if (round % 7 === 0) await pruneObjects(root, 12_000);
    }
  };
  await Promise.all([build(objectStore(root)), build(other), build(other)]);
  expect((await readdir(root)).filter((name) => name.startsWith("."))).toEqual([]);
});

test("a store that cannot be written does not fail the build", async () => {
  await writeFile(root, "a file where the folder should be");
  await objectStore(root).put("a", bytes(10));
  expect(await objectStore(root).get("a")).toBeNull();
});
