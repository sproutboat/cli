import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { applyMigrations, D1QueryError, listMigrations, localRunner, type D1Io, type Runner } from "./d1-cli";
import { HostError, Reported, type AppState, type BoxInfo } from "./host-box";
import { hostReport, hostRunner, migrateOnHost, sproutdStateRunner, type DatabaseSpot } from "./host-d1";
import { createHostIo, type Verbosity } from "./host-output";
import type { ExecResult, RunOptions, Transport } from "./host-ssh";

// The box side runs as the real script under `sh`, with this machine's Bun standing in for the install's.
let root: string;
let state: string;
let project: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sb-host-d1-"));
  state = join(root, "state");
  project = join(root, "project");
  mkdirSync(join(state, "data", "shop"), { recursive: true });
  mkdirSync(join(project, "migrations"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function localTransport(env?: Record<string, string>): Transport & { calls: number } {
  const transport = {
    calls: 0,
    async run(script: string, args: readonly string[] = [], options: RunOptions = {}): Promise<ExecResult> {
      transport.calls += 1;
      const proc = Bun.spawn(["/bin/sh", "-c", script, "sh", ...args], {
        env,
        stdin: options.stdin ?? "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    },
    async hold() {
      return { line: "HELD", release: async () => {} };
    },
    async close() {},
  };
  return transport;
}

const dbPath = () => join(state, "data", "shop", "d1", "DB.sqlite");
const spot = (mode: "read" | "write"): DatabaseSpot => ({
  state,
  name: "shop",
  binding: "DB",
  bun: process.execPath,
  mode,
});
const migration = (name: string, sql: string) => writeFileSync(join(project, "migrations", name), sql);
async function failureOf(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

const quietIo = (overrides: Partial<D1Io> = {}): D1Io => ({
  log: () => {},
  interactive: false,
  tty: false,
  confirm: async () => true,
  ...overrides,
});

describe("the SQL runner on the box", () => {
  test("answers like the local runner for the same statements", async () => {
    const statements = [
      { sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('a;b')" },
      { sql: "INSERT INTO t (v) VALUES (?)", params: ["x"] },
      { sql: "SELECT id, v FROM t ORDER BY id" },
    ];
    const local = await localRunner(join(root, "local.sqlite")).run(statements);
    const remote = await hostRunner(localTransport(), spot("write"), "shop").run(statements);
    expect(remote.map((result) => result.results)).toEqual(local.map((result) => result.results));
    expect(remote.length).toBe(local.length);
    expect(remote[3]!.results).toEqual([
      { id: 1, v: "a;b" },
      { id: 2, v: "x" },
    ]);
  });

  test("a write creates a missing database in WAL mode, a read does not create anything", async () => {
    const reader = hostRunner(localTransport(), spot("read"), "shop");
    await expect(reader.run([{ sql: "SELECT name FROM d1_migrations" }])).rejects.toThrow(/no such table/);
    expect(existsSync(dbPath())).toBe(false);
    await hostRunner(localTransport(), spot("write"), "shop").run([{ sql: "CREATE TABLE t (x)" }]);
    const db = new Database(dbPath(), { readonly: true });
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    db.close();
  });

  test("a failing statement rolls the whole run back and names the statement", async () => {
    const runner = hostRunner(localTransport(), spot("write"), "shop");
    await runner.run([{ sql: "CREATE TABLE t (x)" }]);
    const error = await failureOf(
      runner.run([{ sql: "INSERT INTO t VALUES (1)" }, { sql: "INSERT INTO nope VALUES (1)" }]),
    );
    if (!(error instanceof D1QueryError)) throw error;
    expect(error.statement).toBe(1);
    expect(error.message).toContain("no such table: nope");
    const [count] = await runner.run([{ sql: "SELECT count(*) AS n FROM t" }]);
    expect(count!.results).toEqual([{ n: 0 }]);
  });

  test("writes beside a connection that stays open, as the app's worker does", async () => {
    const runner = hostRunner(localTransport(), spot("write"), "shop");
    await runner.run([{ sql: "CREATE TABLE t (x)" }]);
    const worker = new Database(dbPath());
    worker.run("PRAGMA busy_timeout = 5000");
    worker.run("INSERT INTO t VALUES (1)");
    await runner.run([{ sql: "ALTER TABLE t ADD COLUMN y TEXT" }, { sql: "INSERT INTO t VALUES (2, 'b')" }]);
    expect(worker.query("SELECT x, y FROM t ORDER BY x").all()).toEqual([
      { x: 1, y: null },
      { x: 2, y: "b" },
    ]);
    worker.run("INSERT INTO t VALUES (3, 'c')");
    worker.close();
  });

  test("a database with backup capture is not written", async () => {
    await hostRunner(localTransport(), spot("write"), "shop").run([{ sql: "CREATE TABLE t (x)" }]);
    mkdirSync(`${dbPath()}.ltx`);
    await expect(
      hostRunner(localTransport(), spot("write"), "shop").run([{ sql: "INSERT INTO t VALUES (1)" }]),
    ).rejects.toThrow(/backup capture on/);
    rmSync(`${dbPath()}.ltx`, { recursive: true });
    mkdirSync(join(state, "data", ".sproutd"), { recursive: true });
    writeFileSync(join(state, "data", ".sproutd", "apps"), "app shop /x.so\ncapture shop scope:d1\n");
    await expect(
      hostRunner(localTransport(), spot("write"), "shop").run([{ sql: "INSERT INTO t VALUES (1)" }]),
    ).rejects.toThrow(/backup capture on/);
    expect(new Database(dbPath(), { readonly: true }).query("SELECT count(*) AS n FROM t").get()).toEqual({ n: 0 });
  });

  test("an install without Bun says so", async () => {
    const run = hostRunner(
      localTransport({ PATH: "/nonexistent" }),
      { ...spot("write"), bun: join(root, "no-bun") },
      "shop",
    );
    const error = await failureOf(run.run([{ sql: "SELECT 1" }]));
    expect(error).toBeInstanceOf(HostError);
    expect(error.message).toContain("no Bun");
  });
});

const boxInfo = (overrides: Partial<BoxInfo> = {}): BoxInfo => ({
  system: "Linux x86_64",
  installed: true,
  version: "2026.12.14",
  apps: join(root, "apps"),
  state,
  bin: undefined,
  reloadOfOne: true,
  daemonUp: true,
  missingTools: [],
  compiler: true,
  systemdRun: true,
  kitCached: true,
  ...overrides,
});

function fakeBox(overrides: { info?: Partial<BoxInfo>; exists?: boolean } = {}) {
  const events: string[] = [];
  return {
    events,
    box: {
      probe: async () => boxInfo(overrides.info),
      appState: async (): Promise<AppState> => ({
        exists: overrides.exists ?? true,
        currentIsDirectory: false,
        releases: [],
        releasesOther: [],
        releasesUnreadable: false,
        foreign: false,
        secrets: [],
      }),
      lock: async () => {
        events.push("lock");
        const made = { folder: false, releases: false, lock: false };
        return { made, release: async () => void events.push("release") };
      },
    },
  };
}

async function runOnBox(
  command: "list" | "apply",
  options: {
    verbosity?: Verbosity;
    box?: ReturnType<typeof fakeBox>;
    interactive?: boolean;
    confirm?: () => Promise<boolean>;
  } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const transport = localTransport();
  // The box's own Bun is `process.execPath` here, through the unit's ExecStart path.
  const fake = options.box ?? fakeBox();
  const box = {
    ...fake.box,
    probe: async () => ({ ...(await fake.box.probe()), bin: `${root}/install/daemon/bin/sproutd` }),
  };
  mkdirSync(join(root, "install", "bun"), { recursive: true });
  const bunPath = join(root, "install", "bun", "bun");
  if (!existsSync(bunPath)) Bun.spawnSync(["ln", "-s", process.execPath, bunPath]);
  const verbosity = options.verbosity ?? "normal";
  const io = createHostIo(
    { verbosity, color: false },
    { out: (line) => out.push(line), err: (line) => err.push(line) },
  );
  let failure: Error | undefined;
  try {
    await migrateOnHost(
      {
        command,
        host: "user@box",
        name: "shop",
        binding: "DB",
        dir: join(project, "migrations"),
        dirConfigured: false,
        configFile: "wrangler.jsonc",
        options: {},
        verbosity,
        interactive: options.interactive ?? false,
        confirm: options.confirm ?? (async () => true),
      },
      { box, transport, io },
    );
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  }
  return { out, err, failure, events: fake.events, transport };
}

describe("d1 migrations --host", () => {
  test("apply runs the pending files in order and records them, a second apply has nothing to do", async () => {
    migration("0010_third.sql", "CREATE TABLE c (x);\n");
    migration("0001_first.sql", "CREATE TABLE a (x);\n");
    migration("0002_second.sql", "CREATE TABLE b (x);\nINSERT INTO b VALUES ('semi;colon');\n");
    const first = await runOnBox("apply");
    expect(first.failure).toBeUndefined();
    expect(first.out).toEqual([
      "shop → user@box (sproutd 2026.12.14)",
      "✓ pending          3 migrations",
      "    0001_first.sql",
      "    0002_second.sql",
      "    0010_third.sql",
      "✓ 0001_first.sql   applied",
      "✓ 0002_second.sql  applied",
      "✓ 0010_third.sql   applied",
      "✓ migrated         3 migrations on shop",
    ]);
    expect(first.events).toEqual(["lock", "release"]);
    const db = new Database(dbPath(), { readonly: true });
    expect(db.query("SELECT name FROM d1_migrations ORDER BY id").all()).toEqual([
      { name: "0001_first.sql" },
      { name: "0002_second.sql" },
      { name: "0010_third.sql" },
    ]);
    expect(db.query("SELECT x FROM b").all()).toEqual([{ x: "semi;colon" }]);
    db.close();

    const again = await runOnBox("apply");
    expect(again.out.at(-1)).toBe("✓ migrations       none to apply");
    migration("0011_more.sql", "CREATE TABLE d (x);\n");
    const next = await runOnBox("apply");
    expect(next.out).toContain("✓ 0011_more.sql    applied");
    expect(next.out).not.toContain("✓ 0001_first.sql   applied");
  });

  test("list shows what is pending and changes nothing, and takes no lock", async () => {
    migration("0001_first.sql", "CREATE TABLE a (x);\n");
    const run = await runOnBox("list");
    expect(run.out).toEqual([
      "shop → user@box (sproutd 2026.12.14)",
      "✓ pending          1 migration",
      "    0001_first.sql",
    ]);
    expect(run.events).toEqual([]);
    expect(existsSync(dbPath())).toBe(false);
  });

  test("a failing file stops the run: it is rolled back with its row, earlier ones stay, later ones do not run", async () => {
    migration("0001_ok.sql", "CREATE TABLE a (x);\n");
    migration("0002_bad.sql", "CREATE TABLE b (x);\nINSERT INTO missing VALUES (1);\n");
    migration("0003_never.sql", "CREATE TABLE c (x);\n");
    const run = await runOnBox("apply");
    expect(run.failure).toBeInstanceOf(Reported);
    expect(run.out).toContain("✓ 0001_ok.sql      applied");
    expect(run.err).toEqual([
      "✗ 0002_bad.sql     failed and was rolled back",
      "  0002_bad.sql: no such table: missing",
      "  1 earlier migration stay applied",
    ]);
    expect(run.events).toEqual(["lock", "release"]);
    const db = new Database(dbPath(), { readonly: true });
    expect(db.query("SELECT name FROM d1_migrations").all()).toEqual([{ name: "0001_ok.sql" }]);
    expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('b', 'c')").all()).toEqual([]);
    db.close();
  });

  test("-q leaves the errors and the last line, --verbose adds where the database is", async () => {
    migration("0001_first.sql", "CREATE TABLE a (x);\n");
    const quiet = await runOnBox("apply", { verbosity: "quiet" });
    expect(quiet.out).toEqual(["✓ migrated         1 migration on shop"]);
    migration("0002_second.sql", "CREATE TABLE b (x);\n");
    const loud = await runOnBox("apply", { verbosity: "verbose" });
    expect(loud.out.join("\n")).toContain(`database  ${state}/data/shop/d1/DB.sqlite`);
    expect(loud.out.join("\n")).toContain("table     d1_migrations");
  });

  test("a terminal is asked first and a no stops before any file runs; no terminal and --yes go ahead", async () => {
    migration("0001_first.sql", "CREATE TABLE a (x);\n");
    const asked: string[] = [];
    const refused = await runOnBox("apply", {
      interactive: true,
      confirm: async () => {
        asked.push("asked");
        return false;
      },
    });
    expect(asked).toEqual(["asked"]);
    expect(refused.failure).toBeInstanceOf(Reported);
    expect(refused.err.join("\n")).toContain("cancelled");
    expect(
      existsSync(dbPath())
        ? new Database(dbPath(), { readonly: true }).query("SELECT count(*) AS n FROM d1_migrations").get()
        : { n: 0 },
    ).toEqual({ n: 0 });
    const piped = await runOnBox("apply", { interactive: false });
    expect(piped.failure).toBeUndefined();
  });

  test("an app that is not deployed, a missing folder and a box that is not ready are refused with the next step", async () => {
    migration("0001_first.sql", "CREATE TABLE a (x);\n");
    const notDeployed = await runOnBox("apply", { box: fakeBox({ exists: false }) });
    expect(notDeployed.failure?.message).toContain("run `sproutboat deploy --host user@box` first");
    const notInstalled = await runOnBox("apply", { box: fakeBox({ info: { installed: false } }) });
    expect(notInstalled.failure?.message).toContain("sproutd service install");
    const arm = await runOnBox("apply", { box: fakeBox({ info: { system: "Linux armv7l" } }) });
    expect(arm.failure?.message).toContain("sproutd runs on Linux x86-64 and arm64 only");
    expect(existsSync(dbPath())).toBe(false);
  });

  test("the same SQL file set gives the same table as the local runner", async () => {
    migration("0001_first.sql", "CREATE TABLE a (x);\n");
    migration("0002_second.sql", "ALTER TABLE a ADD COLUMN y TEXT;\n");
    const local = localRunner(join(root, "local.sqlite"));
    await applyMigrations(local, join(project, "migrations"), quietIo());
    await runOnBox("apply");
    const names = (path: string) => {
      const db = new Database(path, { readonly: true });
      const rows = db.query("SELECT id, name FROM d1_migrations ORDER BY id").all();
      const schema = db.query("SELECT sql FROM sqlite_master WHERE name = 'd1_migrations'").get();
      db.close();
      return { rows, schema };
    };
    expect(names(dbPath())).toEqual(names(join(root, "local.sqlite")));
  });
});

describe("a state folder on this machine", () => {
  test("applies to the same file the server's app opens", async () => {
    migration("0001_first.sql", "CREATE TABLE a (x);\n");
    const runner: Runner = sproutdStateRunner(state, "shop", "DB");
    expect(runner.label).toContain("shop database DB");
    const done = await applyMigrations(runner, join(project, "migrations"), quietIo());
    expect(done).toEqual(["0001_first.sql"]);
    expect(new Database(dbPath(), { readonly: true }).query("SELECT x FROM a").all()).toEqual([]);
    expect(await listMigrations(runner, join(project, "migrations"), quietIo())).toEqual([]);
  });

  test("refuses a folder that is not a state folder, and a database with capture on", () => {
    expect(() => sproutdStateRunner(join(root, "elsewhere"), "shop", "DB")).toThrow("not a sproutd state folder");
    mkdirSync(join(state, "data", "shop", "d1"), { recursive: true });
    writeFileSync(`${dbPath()}.ltx.lock`, "");
    expect(() => sproutdStateRunner(state, "shop", "DB")).toThrow("backup capture on");
    expect(() => sproutdStateRunner(state, "../x", "DB")).toThrow("cannot be an app folder");
  });
});

describe("the status lines", () => {
  test("map each migration event to one line", () => {
    const out: string[] = [];
    const io = createHostIo(
      { verbosity: "normal", color: false },
      { out: (line) => out.push(line), err: (line) => out.push(line) },
    );
    const report = hostReport(io, { command: "apply", name: "shop", verbosity: "normal" });
    report.nothing();
    report.finished(2, "x");
    expect(out).toEqual(["✓ migrations       none to apply", "✓ migrated         2 migrations on shop"]);
    expect(readFileSync(new URL("./host-d1.ts", import.meta.url), "utf8")).not.toContain("—");
  });
});
