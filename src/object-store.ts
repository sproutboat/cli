import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { emitLog } from "@sproutboat/dev/log";
import type { ObjectStore } from "@sproutboat/dev/unit-build";
import { dropLock, holdLock } from "./held-locks";

/** About a dozen versions of the runtime: one is 30 to 40 MB. */
export const OBJECT_STORE_LIMIT = 512 * 1024 * 1024;
const STALE_LOCK_MS = 15 * 60_000;
const STALE_WRITE_MS = 60 * 60_000;
const DIGEST_BYTES = 32;
const PARTIAL = ".partial-";

export const objectStoreRoot = (): string =>
  resolve(process.env.SPROUTBOAT_TOOLCHAIN_CACHE ?? resolve(homedir(), ".cache/sproutboat"), "objects");

const checksum = (key: string, object: Uint8Array): Buffer =>
  createHash("sha256").update(`${key}\0`).update(object).digest();

/** Whether `path` is gone. A clean-up that cannot remove something must not fail a build. */
const removed = (path: string): Promise<boolean> =>
  rm(path, { force: true }).then(
    () => true,
    () => false,
  );

/** Drop the objects used longest ago until the rest fit in `limit`. One clean-up at a time; a build never waits for one. */
export async function pruneObjects(root: string, limit: number, now = Date.now()): Promise<number> {
  const lock = `${root}.lock`;
  try {
    holdLock(lock);
  } catch {
    const info = await stat(lock).catch(() => null);
    if (info && now - info.mtimeMs > STALE_LOCK_MS) await rm(lock, { recursive: true, force: true });
    return 0;
  }
  try {
    const kept: { path: string; bytes: number; used: number }[] = [];
    let count = 0;
    for (const name of await readdir(root).catch(() => [])) {
      const path = resolve(root, name);
      const info = await stat(path).catch(() => null);
      if (info === null) continue;
      if (!name.startsWith(PARTIAL)) kept.push({ path, bytes: info.size, used: info.mtimeMs });
      else if (now - info.mtimeMs > STALE_WRITE_MS) await removed(path);
    }
    kept.sort((a, b) => b.used - a.used);
    let total = 0;
    for (const object of kept) {
      total += object.bytes;
      if (total > limit && (await removed(object.path))) count++;
    }
    return count;
  } finally {
    dropLock(lock);
  }
}

/**
 * Objects in one folder for the whole machine, each a file named by its key: the sha256 of key and object, then the object.
 * A file appears complete or not at all, and a reader gets a copy, so neither a killed build nor a clean-up can hurt another build.
 */
export function objectStore(root = objectStoreRoot()): ObjectStore {
  let warned = false;
  return {
    async get(key) {
      const path = resolve(root, key);
      const file = await readFile(path).catch(() => null);
      if (file === null) return null;
      const object = file.subarray(DIGEST_BYTES);
      if (!checksum(key, object).equals(file.subarray(0, DIGEST_BYTES))) {
        await removed(path);
        return null;
      }
      const now = new Date();
      await utimes(path, now, now).catch(() => {});
      return object;
    },
    async put(key, object) {
      const partial = resolve(root, `${PARTIAL}${randomUUID()}`);
      try {
        await mkdir(root, { recursive: true });
        await writeFile(partial, Buffer.concat([checksum(key, object), object]));
        await rename(partial, resolve(root, key));
      } catch (error) {
        await removed(partial);
        if (warned) return;
        warned = true;
        const reason = error instanceof Error ? error.message : String(error);
        emitLog({
          kind: "warn",
          message: `the next build will compile the runtime again: cannot write to ${root}: ${reason}`,
        });
      }
    },
  };
}
