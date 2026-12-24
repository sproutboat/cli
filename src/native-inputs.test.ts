import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeInputs } from "./build";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const embedded = { embedded: true, subtle: false, target: "linux-x86_64", zigBin: "zig" } as const;
const tls = { includeDir: "inc", objects: ["a.o"] };

/** A step that holds a lock folder for a while, as the real ones do while they unpack and compile. */
async function locking<T>(lock: string, value: T, log: string[], name: string): Promise<T> {
  await mkdir(lock);
  try {
    await Bun.sleep(200);
    return value;
  } finally {
    await rm(lock, { recursive: true, force: true });
    log.push(`${name} ended`);
  }
}

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sb-native-inputs-"));
  temporary.push(root);
  return root;
}

test("a failed SQLite step waits for BearSSL: no lock is left when the build exits on the error", async () => {
  const lock = join(await scratch(), ".objects-linux-x86_64.lock");
  const log: string[] = [];
  const failure = await nativeInputs(embedded, {
    sqlite: async () => {
      throw new Error('could not unpack the SQLite amalgamation: Executable not found in $PATH: "unzip"');
    },
    bearssl: () => locking(lock, tls, log, "bearssl"),
  }).then(
    () => "no error",
    (error: Error) => error.message,
  );
  log.push("error reached the CLI");
  expect(failure).toContain("could not unpack the SQLite amalgamation");
  expect(log).toEqual(["bearssl ended", "error reached the CLI"]);
  expect(existsSync(lock)).toBe(false);
});

test("a failed BearSSL step waits for the SQLite compile, and its lock goes too", async () => {
  const lock = join(await scratch(), ".object-linux-x86_64.lock");
  const log: string[] = [];
  const failure = await nativeInputs(embedded, {
    sqlite: () => locking(lock, "sqlite3.o", log, "sqlite"),
    bearssl: async () => {
      throw new Error("timed out waiting for BearSSL cache lock");
    },
  }).then(
    () => "no error",
    (error: Error) => error.message,
  );
  log.push("error reached the CLI");
  expect(failure).toContain("timed out waiting for BearSSL cache lock");
  expect(log).toEqual(["sqlite ended", "error reached the CLI"]);
  expect(existsSync(lock)).toBe(false);
});

test("both steps succeed: the SQLite object and the TLS objects, and a broker build gets BearSSL only for crypto.subtle", async () => {
  const steps = { sqlite: async () => "sqlite3.o", bearssl: async () => tls };
  expect(await nativeInputs(embedded, steps)).toEqual({ sqliteObject: "sqlite3.o", tls });
  expect(await nativeInputs({ ...embedded, embedded: false, subtle: true }, steps)).toEqual({
    sqliteObject: null,
    tls,
  });
  expect(await nativeInputs({ ...embedded, embedded: false }, steps)).toEqual({ sqliteObject: null, tls: null });
});
