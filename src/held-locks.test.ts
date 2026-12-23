import { afterEach, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLog } from "@sproutboat/dev/log";
import { inUnitDir } from "./build";
import { compileCached } from "./compile-cache";

const temporary: string[] = [];
afterEach(async () => {
  setSystemTime();
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sb-held-locks-"));
  temporary.push(root);
  return root;
}

const HOLDER = `
  const { cleanLocksOnSignal, dropLock, holdLock } = await import(${JSON.stringify(join(import.meta.dir, "held-locks.ts"))});
  const { mkdirSync } = await import("node:fs");
  const root = process.argv.at(-1);
  cleanLocksOnSignal();
  holdLock(root + "/first.lock");
  holdLock(root + "/second.lock");
  holdLock(root + "/released.lock");
  dropLock(root + "/released.lock");
  mkdirSync(root + "/released.lock"); // another build has it now
  console.log("holding");
  await Bun.sleep(60_000);
`;

/** A process that holds two locks. Bun starts a child with default signals; `ignore` starts it as `nohup` or a script's `&` would. */
async function holder(root: string, ignore = "") {
  const run = [process.execPath, "-e", HOLDER, root];
  const child = Bun.spawn(ignore ? ["sh", "-c", `trap '' ${ignore}; exec "$@"`, "sh", ...run] : run, {
    stdout: "pipe",
    stderr: "inherit",
  });
  await child.stdout.getReader().read();
  return child;
}

// macOS: without a terminal a hangup counts as ignored (see isIgnored), and a test has none
const signals = (["SIGINT", "SIGTERM", "SIGHUP"] as const).filter(
  (s) => s !== "SIGHUP" || process.platform === "linux",
);

test.each(signals)("%s removes the locks the process holds, and still ends it", async (signal) => {
  const root = await scratch();
  const child = await holder(root);
  child.kill(signal);
  await child.exited;
  expect(child.signalCode).toBe(signal);
  expect(readdirSync(root)).toEqual(["released.lock"]);
});

test.if(process.platform === "linux")("a signal that was ignored at the start stays ignored", async () => {
  const root = await scratch();
  const child = await holder(root, "INT HUP");
  child.kill("SIGINT");
  child.kill("SIGHUP");
  await Bun.sleep(300);
  expect(child.exitCode ?? child.signalCode).toBeNull();
  expect(existsSync(join(root, "first.lock"))).toBe(true);
  child.kill("SIGTERM");
  await child.exited;
  expect(readdirSync(root)).toEqual(["released.lock"]);
});

/** `build` up to the units lock, which is taken already: it holds its other two locks by then, and nothing was compiled. */
async function waitingBuild(...flags: string[]) {
  const project = await scratch();
  await cp(join(import.meta.dir, "../examples/hello"), project, { recursive: true });
  const units = join(project, ".sproutboat/porffor-units/host-broker-release.lock");
  mkdirSync(units, { recursive: true });
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "main.ts"), "build", project, "--target", "host", ...flags],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, SPROUTBOAT_NO_UPDATE_CHECK: "1", NO_COLOR: "1" },
    },
  );
  const locks = () =>
    ["dist", "compile-cache"].flatMap((name) => {
      const folder = join(project, ".sproutboat", name);
      return existsSync(folder) ? readdirSync(folder).filter((entry) => entry.endsWith(".lock")) : [];
    });
  while (locks().length < 2 && child.exitCode === null) await Bun.sleep(20);
  expect(locks()).toHaveLength(2);
  return { child, locks, units };
}

test("Ctrl-C in `build` removes its locks and leaves another build's; the wait has a line, not under -q", async () => {
  const [loud, quiet] = await Promise.all([waitingBuild(), waitingBuild("-q")]);
  await Bun.sleep(7_000);
  for (const { child, locks, units } of [loud, quiet]) {
    child.kill("SIGINT");
    await child.exited;
    expect(child.signalCode).toBe("SIGINT");
    expect(locks()).toEqual([]);
    expect(existsSync(units)).toBe(true);
  }
  const lines = (await new Response(loud.child.stderr).text()).split("\n").filter((line) => line.includes("waiting"));
  expect(lines).toEqual([`… waiting          for another build, which holds ${loud.units}`]);
  expect(await new Response(quiet.child.stderr).text()).not.toContain("waiting");
}, 30_000);

test("a build that waits for a lock says so once, after five seconds, and goes on when it is free", async () => {
  const root = await scratch();
  const cacheLock = join(root, "key.lock");
  const unitLock = join(root, "units.lock");
  mkdirSync(cacheLock);
  mkdirSync(unitLock);
  const said: string[] = [];
  const waiters = withLog(
    (event) => void (event.kind === "warn" && said.push(event.message)),
    () =>
      Promise.all([
        compileCached(root, "key", join(root, "out"), (path) => writeFile(path, "binary")),
        inUnitDir(join(root, "units"), async () => {}),
      ]),
  );
  await Bun.sleep(4_000);
  expect(said).toEqual([]);
  await Bun.sleep(2_000);
  expect(said.sort()).toEqual([`waiting for another build: ${cacheLock}`, `waiting for another build: ${unitLock}`]);
  await rm(cacheLock, { recursive: true });
  await rm(unitLock, { recursive: true });
  expect((await waiters)[0]).toBe("miss");
  expect(said).toHaveLength(2);
}, 15_000);

test("the timeout says which folder to delete", async () => {
  const root = await scratch();
  mkdirSync(join(root, "key.lock"));
  mkdirSync(join(root, "units.lock"));
  const messages = Promise.all(
    [compileCached(root, "key", join(root, "out"), async () => {}), inUnitDir(join(root, "units"), async () => {})].map(
      (waiter) => waiter.then(String, (error: Error) => error.message),
    ),
  );
  await Bun.sleep(200);
  setSystemTime(new Date(Date.now() + 13 * 60_000));
  const end = "; if no other build is running, delete that folder";
  expect(await messages).toEqual([
    `timed out waiting for compile cache lock ${join(root, "key.lock")}${end}`,
    `timed out waiting for artifact lock ${join(root, "units.lock")}${end}`,
  ]);
});
