import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configMigrationsDir, parseProjectConfig } from "./account-field";
import type { JsonObject } from "./json";
import { FAKE_KEY, startFakeCloud, type FakeOptions } from "./cloud-fake";
import {
  nextMigrationNumber,
  parseD1Flags,
  pickBinding,
  localDatabasePath,
  createMigration,
  executeSql,
  localRunner,
  type D1Io,
} from "./d1-cli";

const MAIN = join(import.meta.dir, "main.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function project(extra = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "sb-d1-"));
  roots.push(dir);
  writeFileSync(
    join(dir, "sproutboat.jsonc"),
    `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-09-07", "d1_databases": ["DB"] ${extra} }`,
  );
  return dir;
}

async function cli(
  dir: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      NO_COLOR: "1",
      SPROUTBOAT_NO_UPDATE_CHECK: "1",
      SPROUTBOAT_API_TOKEN: "",
      SPROUTBOAT_TOKEN: "",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

const quiet: D1Io = { log: () => {}, interactive: false, tty: false, confirm: async () => true };

describe("arguments and config", () => {
  test("flags: values, =values, booleans and refusals", () => {
    const usage = "d1 execute";
    expect(parseD1Flags(["DB", "--command", "SELECT 1", "--json", "-y"], usage)).toEqual({
      positional: ["DB"],
      flags: { command: "SELECT 1", json: true, local: false, remote: false, yes: true },
    });
    expect(parseD1Flags(["DB", "--file=a.sql", "--remote", "--account", "acme"], usage).flags).toMatchObject({
      file: "a.sql",
      remote: true,
      account: "acme",
    });
    expect(() => parseD1Flags(["--local", "--remote"], usage)).toThrow("at the same time");
    expect(() => parseD1Flags(["--remote", "--persist-to", "x"], usage)).toThrow("local database");
    expect(() => parseD1Flags(["--command"], usage)).toThrow("needs a value");
    expect(() => parseD1Flags(["--wat"], usage)).toThrow("Unknown argument: wat");
  });

  test("migrations_dir is a CLI field: validated, then hidden from the shared schema", () => {
    const base = `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-09-07"`;
    expect(parseProjectConfig(`${base}, "migrations_dir": "db/migrations" }`).ok).toBe(true);
    expect(configMigrationsDir(`${base}, "migrations_dir": "db/migrations" }`)).toBe("db/migrations");
    expect(configMigrationsDir(`${base} }`)).toBeUndefined();
    for (const bad of ["../up", "/abs", "C:\\x", "", "a/../../b"]) {
      const parsed = parseProjectConfig(`${base}, "migrations_dir": ${JSON.stringify(bad)} }`);
      expect(parsed.ok).toBe(false);
    }
    expect(parseProjectConfig(`${base}, "account": "acme", "migrations_dir": "m" }`).ok).toBe(true);
  });

  test("a binding is found by name, and a miss lists the project's own", () => {
    const config = parseProjectConfig(
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-09-07", "d1_databases": ["DB", { "binding": "LOGS", "id": "d1_0123456789abcdef01234567" }] }`,
    );
    if (!config.ok) throw new Error("config");
    expect(pickBinding(config.value, "DB")).toEqual({ binding: "DB" });
    expect(pickBinding(config.value, "main-db", { "main-db": "DB" })).toEqual({ binding: "DB" });
    expect(() => pickBinding(config.value, "NOPE")).toThrow('no D1 binding "NOPE" in the config (it has: DB, LOGS)');
    expect(localDatabasePath("/p", { binding: "DB" })).toBe("/p/.sproutboat/dev/d1/DB.sqlite");
    expect(localDatabasePath("/p", { binding: "LOGS", resourceId: "d1_0123456789abcdef01234567" }, "state")).toBe(
      "/p/state/resources/d1_0123456789abcdef01234567.sqlite",
    );
  });

  test("migration files are numbered one past the highest and named from the message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-mig-"));
    roots.push(dir);
    const folder = join(dir, "migrations");
    expect(nextMigrationNumber(folder)).toBe("0001");
    expect(await createMigration(folder, "create users table", quiet, new Date("2026-11-11T10:00:00Z"))).toBe(
      "0001_create_users_table.sql",
    );
    writeFileSync(join(folder, "0007_gap.sql"), "");
    expect(await createMigration(folder, "next", quiet)).toBe("0008_next.sql");
    expect(readFileSync(join(folder, "0001_create_users_table.sql"), "utf8")).toBe(
      "-- Migration number: 0001 \t 2026-11-11T10:00:00.000Z\n",
    );
  });
});

describe("local database", () => {
  test("execute runs every statement in order and prints JSON when stdout is not a terminal", async () => {
    const dir = project();
    const run = await cli(dir, [
      "d1",
      "execute",
      "DB",
      "--command",
      "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t (name) VALUES ('a;b'); SELECT * FROM t",
      "--json",
    ]);
    expect(run.code).toBe(0);
    // --json is only the JSON, and a local result carries the duration alone, as Wrangler's does.
    const results = JSON.parse(run.stdout);
    expect(results).toHaveLength(3);
    expect(results[1].meta).toEqual({ duration: expect.any(Number) });
    expect(results[2]).toMatchObject({ success: true, results: [{ id: 1, name: "a;b" }] });
    expect(readdirSync(join(dir, ".sproutboat/dev/d1"))).toContain("DB.sqlite");
    expect(run.stderr).not.toContain("Executing");
    const plain = await cli(dir, ["d1", "execute", "DB", "--command", "SELECT 1 AS one"]);
    expect(plain.stdout).toContain(
      "Resource location: local \n\nUse --remote if you want to access the remote instance.",
    );
    expect(plain.stdout).toContain("🌀 Executing on local database DB (DB) from .sproutboat/dev/d1:");
    expect(plain.stdout).toContain("🚣 1 command executed successfully.");
  });

  test("under --json an error is JSON on stdout after a blank line, with exit 1 and nothing on stderr", async () => {
    const dir = project();
    const bad = await cli(dir, ["d1", "execute", "DB", "--command", "SELECT nope FROM nowhere", "--json"]);
    expect(bad.code).toBe(1);
    expect(bad.stdout.startsWith("\n{")).toBe(true);
    expect(JSON.parse(bad.stdout)).toEqual({ error: { text: "no such table: nowhere" } });
    expect(bad.stderr).not.toContain("✗");
    const missing = await cli(dir, ["d1", "execute", "DB", "--json"]);
    expect(JSON.parse(missing.stdout).error.text).toStartWith("Missing required option --command or --file.");
  });

  test("in a terminal the results are Wrangler's table, one per result with rows", async () => {
    const dir = project();
    const lines: string[] = [];
    const io: D1Io = { log: (line) => lines.push(line), interactive: true, tty: true, confirm: async () => true };
    const runner = localRunner(join(dir, "tty.sqlite"));
    const sql =
      "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t (name) VALUES ('a'), (NULL); SELECT * FROM t";
    await executeSql({
      flags: { json: false, local: false, remote: false, yes: false, command: sql },
      runner,
      target: { name: "DB", id: "DB", directory: ".sproutboat/dev/d1" },
      remote: false,
      io,
      cwd: dir,
    });
    expect(lines).toEqual([
      "🌀 Executing on local database DB (DB) from .sproutboat/dev/d1:",
      "🌀 To execute on your remote database, add a --remote flag to your sproutboat command.",
      "🚣 3 commands executed successfully.",
      [
        "┌────┬──────┐",
        "│ id │ name │",
        "├────┼──────┤",
        "│ 1  │ a    │",
        "├────┼──────┤",
        "│ 2  │ null │",
        "└────┴──────┘",
      ].join("\n"),
    ]);
  });

  test("--file runs a script, and a failure rolls the whole script back", async () => {
    const dir = project();
    writeFileSync(join(dir, "seed.sql"), "CREATE TABLE a (x);\nINSERT INTO a VALUES (1);\n-- done\n");
    expect((await cli(dir, ["d1", "execute", "DB", "--file", "seed.sql"])).code).toBe(0);
    writeFileSync(join(dir, "bad.sql"), "CREATE TABLE b (x); INSERT INTO nope VALUES (1);");
    const bad = await cli(dir, ["d1", "execute", "DB", "--file", "bad.sql"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("no such table: nope");
    const after = await cli(dir, [
      "d1",
      "execute",
      "DB",
      "--command",
      "SELECT name FROM sqlite_master WHERE name IN ('a','b')",
      "--json",
    ]);
    expect(JSON.parse(after.stdout)[0].results).toEqual([{ name: "a" }]);
    expect((await cli(dir, ["d1", "execute", "DB", "--file", "missing.sql"])).stderr).toContain(
      'Unable to read SQL text file "missing.sql"',
    );
  });

  test("it needs exactly one of --command and --file, and a binding the project has", async () => {
    const dir = project();
    // Wrangler's exit code for all of these is 1.
    expect((await cli(dir, ["d1", "execute", "DB"])).code).toBe(1);
    const both = await cli(dir, ["d1", "execute", "DB", "--command", "SELECT 1", "--file", "x.sql"]);
    expect(both.code).toBe(1);
    expect(both.stderr).toContain("can't provide both --command and --file");
    const miss = await cli(dir, ["d1", "execute", "OTHER", "--command", "SELECT 1"]);
    expect(miss.code).toBe(1);
    expect(miss.stderr).toContain("Couldn't find a D1 DB with the name or binding 'OTHER'");
    expect((await cli(dir, ["d1", "execute", "--command", "SELECT 1"])).code).toBe(1);
    expect((await cli(dir, ["d1", "migrations"])).code).toBe(2);
  });

  test("--persist-to moves the database", async () => {
    const dir = project();
    expect(
      (await cli(dir, ["d1", "execute", "DB", "--command", "CREATE TABLE t (x)", "--persist-to", "state"])).code,
    ).toBe(0);
    expect(readdirSync(join(dir, "state/d1"))).toEqual(["DB.sqlite"]);
  });

  test("migrations: create, list, apply in order with tracking rows, and apply again is a no-op", async () => {
    const dir = project();
    expect((await cli(dir, ["d1", "migrations", "create", "DB", "create users"])).stdout).toContain(
      "0001_create_users.sql",
    );
    expect((await cli(dir, ["d1", "migrations", "create", "DB", "add email"])).stdout).toContain("0002_add_email.sql");
    writeFileSync(
      join(dir, "migrations/0001_create_users.sql"),
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);\n",
    );
    writeFileSync(
      join(dir, "migrations/0002_add_email.sql"),
      "ALTER TABLE users ADD COLUMN email TEXT;\nINSERT INTO users (name, email) VALUES ('a', 'a@x.test');\n",
    );
    const list = await cli(dir, ["d1", "migrations", "list", "DB"]);
    expect(list.stdout).toContain("Migrations to be applied:");
    expect(list.stdout).toContain("0001_create_users.sql");
    const apply = await cli(dir, ["d1", "migrations", "apply", "DB"]);
    expect(apply.code).toBe(0);
    expect(apply.stdout).toContain("2 migrations applied");
    const rows = await cli(dir, [
      "d1",
      "execute",
      "DB",
      "--command",
      "SELECT name FROM d1_migrations ORDER BY id; SELECT email FROM users",
      "--json",
    ]);
    const [applied, users] = JSON.parse(rows.stdout);
    expect(applied.results).toEqual([{ name: "0001_create_users.sql" }, { name: "0002_add_email.sql" }]);
    expect(users.results).toEqual([{ email: "a@x.test" }]);
    expect((await cli(dir, ["d1", "migrations", "list", "DB"])).stdout).toContain("No migrations to apply");
    expect((await cli(dir, ["d1", "migrations", "apply", "DB"])).stdout).toContain("No migrations to apply");
    // A later migration is the only pending one.
    writeFileSync(join(dir, "migrations/0003_more.sql"), "INSERT INTO users (name) VALUES ('b');\n");
    const next = await cli(dir, ["d1", "migrations", "apply", "DB"]);
    expect(next.stdout).toContain("1 migration applied");
  });

  test("a failing migration is rolled back with its row, earlier ones stay, later ones do not run", async () => {
    const dir = project();
    mkdirSync(join(dir, "migrations"));
    writeFileSync(join(dir, "migrations/0001_ok.sql"), "CREATE TABLE t (x);");
    writeFileSync(join(dir, "migrations/0002_bad.sql"), "INSERT INTO t VALUES (1); INSERT INTO missing VALUES (1);");
    writeFileSync(join(dir, "migrations/0003_never.sql"), "CREATE TABLE never (x);");
    const apply = await cli(dir, ["d1", "migrations", "apply", "DB"]);
    expect(apply.code).toBe(1);
    expect(apply.stderr).toContain("0002_bad.sql: no such table: missing");
    expect(apply.stderr).toContain("1 earlier migration stay applied");
    const state = await cli(dir, [
      "d1",
      "execute",
      "DB",
      "--command",
      "SELECT name FROM d1_migrations; SELECT count(*) AS n FROM t; SELECT name FROM sqlite_master WHERE name = 'never'",
      "--json",
    ]);
    const [names, count, never] = JSON.parse(state.stdout);
    expect(names.results).toEqual([{ name: "0001_ok.sql" }]);
    expect(count.results).toEqual([{ n: 0 }]);
    expect(never.results).toEqual([]);
  });

  test("migrations_dir moves the folder", async () => {
    const dir = project(`, "migrations_dir": "db/migrations"`);
    expect((await cli(dir, ["d1", "migrations", "create", "DB", "first"])).code).toBe(0);
    expect(readdirSync(join(dir, "db/migrations"))).toEqual(["0001_first.sql"]);
    expect((await cli(dir, ["check"])).stderr).not.toContain("unsupported config field");
  });
});

describe("local D1 export", () => {
  test("execute restores values, generated columns, sequences and triggers without replaying their effects", async () => {
    const dir = project();
    const source = localRunner(localDatabasePath(dir, { binding: "DB" }, "state"));
    await source.run([
      {
        sql: `
          CREATE TABLE "a""b" (id INTEGER PRIMARY KEY AUTOINCREMENT, "a b" TEXT, value, size AS (length(value)));
          CREATE TABLE log (id INTEGER);
          CREATE TRIGGER record AFTER INSERT ON "a""b" BEGIN INSERT INTO log VALUES (new.id); END;
          CREATE INDEX by_name ON "a""b" ("a b");
          CREATE VIEW names AS SELECT "a b" AS name FROM "a""b";
          INSERT INTO "a""b" VALUES (1, 'O''Brien; λ', X'00ff'), (2, 'a'||char(0)||'b', 9007199254740993),
            (3, NULL, 2.75), (7, 'deleted', NULL);
          DELETE FROM "a""b" WHERE id = 7;
        `,
      },
    ]);
    writeFileSync(join(dir, "backup.sql"), "previous");
    const dump = await cli(dir, ["d1", "export", "DB", "--persist-to", "state", "--output=backup.sql", "--json"]);
    expect(dump.code).toBe(0);
    expect(JSON.parse(dump.stdout)).toEqual({ output: "backup.sql", tables: 2, rows: 7 });
    expect(dump.stderr).not.toContain("Brien");
    if (process.platform !== "win32") expect(statSync(join(dir, "backup.sql")).mode & 0o777).toBe(0o600);
    expect((await cli(dir, ["d1", "execute", "DB", "--file", "backup.sql"])).code).toBe(0);
    const restored = localRunner(localDatabasePath(dir, { binding: "DB" }));
    const result = await restored.run([
      {
        sql: `
          SELECT "a b" AS name, hex(value) AS blob, size FROM "a""b" INDEXED BY by_name WHERE id=1;
          SELECT hex("a b") AS name, quote(value) AS n FROM "a""b" WHERE id=2;
          SELECT name FROM names WHERE name IS NULL;
          SELECT value FROM "a""b" WHERE id=3;
          INSERT INTO "a""b" DEFAULT VALUES;
          SELECT id FROM log ORDER BY id;
        `,
      },
    ]);
    expect(result.map((entry) => entry.results)).toEqual([
      [{ name: "O'Brien; λ", blob: "00FF", size: 2 }],
      [{ name: "610062", n: "9007199254740993" }],
      [{ name: null }],
      [{ value: 2.75 }],
      [],
      [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 7 }, { id: 8 }],
    ]);
  });

  test("a selected table's schema and data restore separately", async () => {
    const dir = project();
    const db = localRunner(localDatabasePath(dir, { binding: "DB" }));
    await db.run([{ sql: "CREATE TABLE t(x); CREATE TABLE other(x); INSERT INTO t VALUES ('sensitive')" }]);
    const args = ["d1", "export", "DB", "--local", "--table", "t", "--output"];
    const schema = await cli(dir, [...args, "schema.sql", "--no-data"]);
    expect(schema.code).toBe(0);
    expect(schema.stdout).toContain("schema.sql");
    const data = await cli(dir, [...args, "data.sql", "--no-schema"]);
    expect(data.code).toBe(0);
    expect(data.stdout + data.stderr).not.toContain("sensitive");
    const target = project();
    const restore = (file: string) => cli(target, ["d1", "execute", "DB", "--file", join(dir, file)]);
    expect((await restore("schema.sql")).code).toBe(0);
    const copy = localRunner(localDatabasePath(target, { binding: "DB" }));
    const [tables, empty] = await copy.run([{ sql: "SELECT name FROM sqlite_schema; SELECT x FROM t" }]);
    expect(tables!.results).toEqual([{ name: "t" }]);
    expect(empty!.results).toEqual([]);
    expect((await restore("data.sql")).code).toBe(0);
    expect((await copy.run([{ sql: "SELECT x FROM t" }]))[0]!.results).toEqual([{ x: "sensitive" }]);
  });

  test("export reads committed WAL data while another connection is writing", async () => {
    const dir = project();
    const path = localDatabasePath(dir, { binding: "DB" });
    await localRunner(path).run([{ sql: "CREATE TABLE t(x)" }]);
    using writer = new Database(path);
    writer.run("PRAGMA journal_mode = WAL");
    writer.run("INSERT INTO t VALUES ('committed')");
    writer.run("BEGIN IMMEDIATE");
    writer.run("INSERT INTO t VALUES ('pending')");
    const out = await cli(dir, ["d1", "export", "DB", "--output", "snapshot.sql"]);
    writer.run("ROLLBACK");
    expect(out.code).toBe(0);
    const sql = readFileSync(join(dir, "snapshot.sql"), "utf8");
    expect(sql).toContain("'committed'");
    expect(sql).not.toContain("'pending'");
  });

  test("invalid requests leave the database and destination alone", async () => {
    const dir = project();
    const args = ["d1", "export", "DB"];
    const out = [...args, "--output", "dump.sql"];
    expect((await cli(dir, args)).stderr).toContain("--output");
    expect((await cli(dir, [...out, "--no-data", "--no-schema"])).code).toBe(2);
    expect((await cli(dir, [...out, "--remote"])).code).toBe(2);
    expect((await cli(dir, out)).code).toBe(1);
    expect(readdirSync(dir)).toEqual(["sproutboat.jsonc"]);
    const path = localDatabasePath(dir, { binding: "DB" });
    const db = localRunner(path);
    await db.run([{ sql: "CREATE TABLE t(x)" }]);
    expect((await cli(dir, [...args, "--output", path])).code).toBe(1);
    writeFileSync(join(dir, "dump.sql"), "previous");
    const before = readdirSync(dir);
    const missing = await cli(dir, [...out, "--table=missing", "--json"]);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout).error.text).toContain("missing");
    expect((await cli(dir, [...args, "--output", ".sproutboat"])).code).toBe(1);
    expect(readFileSync(join(dir, "dump.sql"), "utf8")).toBe("previous");
    expect(readdirSync(dir)).toEqual(before);
    expect((await db.run([{ sql: "SELECT * FROM t" }]))[0]!.results).toEqual([]);
  });
});

describe("remote database on a Cloud endpoint", () => {
  async function withCloud(
    options: FakeOptions,
    run: (cloud: ReturnType<typeof startFakeCloud>, env: Record<string, string>) => Promise<void>,
  ) {
    const cloud = startFakeCloud({ appExists: true, d1: ["DB"], ...options });
    try {
      await run(cloud, { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY });
    } finally {
      cloud.stop();
    }
  }

  test("execute --remote posts one transaction to the app's database and prints the results", async () => {
    await withCloud({}, async (cloud, env) => {
      const dir = project();
      const run = await cli(
        dir,
        [
          "d1",
          "execute",
          "DB",
          "--remote",
          "--command",
          "CREATE TABLE t (x); INSERT INTO t VALUES (1); SELECT x FROM t",
          "--json",
        ],
        env,
      );
      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout)[2].results).toEqual([{ x: 1 }]);
      expect(cloud.calls.some((call) => call.method === "POST" && call.path === "/v1/apps/hello/d1/DB/query")).toBe(
        true,
      );
      expect(cloud.d1Requests[0]).toMatchObject({ transaction: true });
      const plain = await cli(dir, ["d1", "execute", "DB", "--remote", "--command", "SELECT 1 AS one"], env);
      expect(plain.stdout).toContain("Resource location: remote \n\n");
      expect(plain.stdout).toContain("🌀 Executing on remote database DB (DB):");
      expect(plain.stdout).toContain(
        "🌀 To execute on your local development database, remove the --remote flag from your sproutboat command.",
      );
      expect(plain.stdout).toMatch(/🚣 Executed 1 command in \d+\.\d\dms/);
      // Nothing touched the local database.
      expect(() => readdirSync(join(dir, ".sproutboat/dev/d1"))).toThrow();
    });
  });

  test("--api-url (the global flag) picks the endpoint, in both forms, and an unknown flag is refused", async () => {
    await withCloud({}, async (cloud) => {
      const env = { SPROUTBOAT_API_URL: "http://127.0.0.1:9", SPROUTBOAT_API_TOKEN: FAKE_KEY };
      for (const url of [["--api-url", cloud.url], [`--api-url=${cloud.url}`]]) {
        const run = await cli(
          project(),
          ["d1", "execute", "DB", "--remote", "--command", "SELECT 1 AS one", "--json", ...url],
          env,
        );
        expect(run.code).toBe(0);
        expect(JSON.parse(run.stdout)[0].results).toEqual([{ one: 1 }]);
      }
      const typo = await cli(project(), ["d1", "execute", "DB", "--remote", "--comand", "SELECT 1"], env);
      expect(typo.code).toBe(1);
      expect(typo.stderr).toContain("Unknown argument: comand");
      const stray = await cli(project(), ["d1", "migrations", "create", "DB", "users", "--remote"], env);
      expect(stray.code).toBe(2);
      expect(stray.stderr).toContain("unknown option --remote");
    });
  });

  test("a SQL error names the message and leaves the database as it was", async () => {
    await withCloud({}, async (cloud, env) => {
      const dir = project();
      const run = await cli(
        dir,
        ["d1", "execute", "DB", "--remote", "--command", "CREATE TABLE t (x); INSERT INTO nope VALUES (1)"],
        env,
      );
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("no such table: nope");
      expect(cloud.databases.get("DB")!.query("SELECT name FROM sqlite_master WHERE name = 't'").all()).toEqual([]);
    });
  });

  test("migrations apply --remote records each migration with its tracking row", async () => {
    await withCloud({}, async (cloud, env) => {
      const dir = project();
      mkdirSync(join(dir, "migrations"));
      writeFileSync(join(dir, "migrations/0001_users.sql"), "CREATE TABLE users (id INTEGER PRIMARY KEY);");
      writeFileSync(join(dir, "migrations/0002_rows.sql"), "INSERT INTO users DEFAULT VALUES;");
      expect((await cli(dir, ["d1", "migrations", "list", "DB", "--remote"], env)).stdout).toContain("0001_users.sql");
      const apply = await cli(dir, ["d1", "migrations", "apply", "DB", "--remote"], env);
      expect(apply.code).toBe(0);
      expect(cloud.databases.get("DB")!.query("SELECT name FROM d1_migrations ORDER BY id").all()).toEqual([
        { name: "0001_users.sql" },
        { name: "0002_rows.sql" },
      ]);
      const migration = cloud.d1Requests.find(
        (body) =>
          JSON.stringify(body).includes("0002_rows.sql") &&
          JSON.stringify(body).includes('INSERT INTO \\"d1_migrations\\"'),
      );
      expect(migration).toMatchObject({
        transaction: true,
        statements: [{ sql: expect.stringContaining("INSERT INTO users") }, { params: ["0002_rows.sql"] }],
      });
      expect((await cli(dir, ["d1", "migrations", "list", "DB", "--remote"], env)).stdout).toContain(
        "No migrations to apply",
      );
    });
  });

  test("a key without data:write may SELECT but is told which grant it lacks and how to get it", async () => {
    await withCloud({ denyPermissions: ["data:write"] }, async (_cloud, env) => {
      const dir = project();
      expect((await cli(dir, ["d1", "execute", "DB", "--remote", "--command", "SELECT 1 AS one"], env)).code).toBe(0);
      const write = await cli(dir, ["d1", "execute", "DB", "--remote", "--command", "CREATE TABLE t (x)"], env);
      expect(write.code).toBe(1);
      expect(write.stderr).toContain("lacks the data:write grant");
      expect(write.stderr).toContain("Deploy and data");
    });
    await withCloud({ denyPermissions: ["data:read"] }, async (_cloud, env) => {
      const read = await cli(project(), ["d1", "execute", "DB", "--remote", "--command", "SELECT 1"], env);
      expect(read.code).toBe(1);
      expect(read.stderr).toContain("lacks the data:read grant");
      expect(read.stderr).toContain("Read data");
    });
  });

  const failures: [string, number, JsonObject, string, Record<string, string>?][] = [
    [
      "a rate limit says when to retry",
      429,
      { error: "too many requests", reason: "rate", retry_after: 3 },
      "try again in 3 s",
    ],
    [
      "a busy host reads retry-after from the header",
      503,
      { error: "busy", reason: "busy" },
      "try again in 7 s",
      { "retry-after": "7" },
    ],
    [
      "an unavailable host says remote D1 isn't there yet",
      503,
      { error: "x", reason: "host-unavailable" },
      "remote D1/R2 isn't available on this Cloud host yet",
    ],
    [
      "a failed audit says the request was not served",
      503,
      { error: "x", reason: "audit-unavailable" },
      "read before retrying",
    ],
    [
      "an agent error from a Cloud that has the routes shows its reason and message, not 'not available yet'",
      502,
      { error: "the host agent could not handle the request (500)", reason: "agent-error" },
      "the host's agent failed (agent-error): the host agent could not handle the request (500)",
    ],
    [
      "a write whose result did not come back says not to run the statements again",
      502,
      {
        error: "the host's answer was lost; the statements may or may not",
        reason: "write-unknown",
        committed: "unknown",
      },
      "Do not run them again as they are: read the data first",
    ],
    [
      "a 502 with no reason (an older Cloud or a proxy) says remote D1 isn't there yet",
      502,
      { error: "bad gateway" },
      "remote D1/R2 isn't available on this Cloud host yet",
    ],
    ["a 501 says remote D1 isn't there yet", 501, {}, "remote D1/R2 isn't available on this Cloud host yet"],
    ["a bare 503 says remote D1 isn't there yet", 503, {}, "remote D1/R2 isn't available on this Cloud host yet"],
    [
      "a database with backup capture on says remote writes are not available",
      409,
      { error: "x", reason: "capture-active" },
      "remote writes are not available for a database with backup capture on; write through your app",
    ],
    [
      "an invalid database name says so",
      400,
      { error: "invalid database name", reason: "invalid", path: "database" },
      'the Cloud rejected the database name "DB": invalid database name',
    ],
    ["a damaged database file says so", 409, { error: "x", reason: "bad-database" }, "not a valid database"],
    [
      "a query over the memory limit says so",
      422,
      { error: "x", reason: "memory-limit" },
      "more memory than the host allows",
    ],
    ["a full quota says so", 507, { error: "x", reason: "quota-exceeded" }, "quota exceeded"],
    [
      "the agent's own timeout says the query was rolled back and nothing was committed",
      504,
      { error: "x", reason: "timeout", committed: "no" },
      "rolled back: nothing was committed",
    ],
    [
      "the Cloud's own timeout says the write may or may not have been applied",
      504,
      { error: "x", reason: "timeout", committed: "unknown" },
      "the write may or may not have been applied: read the data before you retry",
    ],
    [
      "a timeout with no committed field is treated as unknown",
      504,
      { error: "x", reason: "timeout" },
      "may or may not have been applied",
    ],
    [
      "refused SQL shows the Cloud's reason",
      400,
      { error: "ATTACH is not allowed", reason: "refused" },
      "the Cloud refused this SQL: ATTACH is not allowed",
    ],
  ];
  for (const [title, status, body, expected, headers] of failures)
    test(title, async () => {
      await withCloud({ dataFailure: { status, body, headers } }, async (_cloud, env) => {
        const run = await cli(project(), ["d1", "execute", "DB", "--remote", "--command", "SELECT 1"], env);
        expect(run.code).toBe(1);
        expect(run.stderr).toContain(expected);
        expect(run.stderr).not.toContain("HTTP");
      });
    });

  test("a write whose result did not come back (502 write-unknown) is sent once and never says try again", async () => {
    for (const committed of ["unknown", "yes"]) {
      const dataFailure = {
        status: 502,
        body: { error: "the host's answer was lost", reason: "write-unknown", committed },
        headers: { "retry-after": "1" },
      };
      await withCloud({ dataFailure }, async (cloud, env) => {
        const command = ["d1", "execute", "DB", "--remote", "--command", "INSERT INTO notes (body) VALUES ('once')"];
        const run = await cli(project(), command, env);
        expect(run.code).toBe(1);
        expect(run.stderr).toContain(
          committed === "yes" ? "the statements ran on the host" : "may or may not have been applied",
        );
        expect(run.stderr).toContain("Do not run them again");
        expect(run.stderr).not.toMatch(/try again|retry/i);
        expect(cloud.calls.filter((call) => call.method === "POST" && call.path.endsWith("/d1/DB/query"))).toHaveLength(
          1,
        );
      });
    }
  });

  test("a SQL error names the failing statement", async () => {
    await withCloud(
      { dataFailure: { status: 400, body: { error: "no such table: nope", reason: "sql-error", statement: 1 } } },
      async (_cloud, env) => {
        const run = await cli(
          project(),
          ["d1", "execute", "DB", "--remote", "--command", "SELECT 1; SELECT * FROM nope"],
          env,
        );
        expect(run.code).toBe(1);
        expect(run.stderr).toContain("no such table: nope");
      },
    );
  });

  test("an app that is not deployed, and a database it does not have, each say so", async () => {
    await withCloud({ appExists: false }, async (_cloud, env) => {
      const run = await cli(project(), ["d1", "execute", "DB", "--remote", "--command", "SELECT 1"], env);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("hello is not deployed yet");
    });
    await withCloud({ d1: [] }, async (_cloud, env) => {
      const run = await cli(project(), ["d1", "execute", "DB", "--remote", "--command", "SELECT 1"], env);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain('has no D1 database "DB" on its host yet');
    });
  });

  test("an oversized file is refused before any request", async () => {
    await withCloud({}, async (cloud, env) => {
      const dir = project();
      writeFileSync(join(dir, "big.sql"), `INSERT INTO t VALUES ('${"x".repeat(4 * 1024 * 1024)}');`);
      const run = await cli(dir, ["d1", "execute", "DB", "--remote", "--file", "big.sql"], env);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("at most 4 MiB");
      expect(cloud.d1Requests).toEqual([]);
    });
  });
});

describe("remote database on an endpoint that is not a Cloud", () => {
  test("it is refused before any query is sent", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("not found", { status: 404 }) });
    try {
      const run = await cli(project(), ["d1", "execute", "DB", "--remote", "--command", "SELECT 1"], {
        SPROUTBOAT_API_URL: `http://127.0.0.1:${server.port}`,
        SPROUTBOAT_TOKEN: "test-token",
      });
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("is not a Sproutboat Cloud endpoint");
    } finally {
      server.stop(true);
    }
  });
});

describe("migrations create", () => {
  test("the dev state directory is not created by migrations create", async () => {
    const dir = project();
    await cli(dir, ["d1", "migrations", "create", "DB", "x"]);
    expect(readdirSync(dir)).not.toContain(".sproutboat");
  });
});

describe("global flags", () => {
  test("--profile picks the stored login, and -c and --cwd find the project", async () => {
    const cloud = startFakeCloud({ appExists: true, d1: ["DB"] });
    const dir = project();
    const config = mkdtempSync(join(tmpdir(), "sb-d1-profiles-"));
    roots.push(config);
    mkdirSync(join(config, "sproutboat"), { recursive: true });
    const elsewhere = mkdtempSync(join(tmpdir(), "sb-d1-elsewhere-"));
    roots.push(elsewhere);
    // The default login is a place nothing listens on; the named profile is the fake Cloud.
    const name = `127.0.0.1-${new URL(cloud.url).port}`;
    writeFileSync(
      join(config, "sproutboat", "logins.json"),
      JSON.stringify({
        version: 2,
        activeProfile: "default",
        profiles: {
          default: { endpoint: "http://127.0.0.1:9", store: "file", teams: {}, token: "nobody" },
          [name]: {
            endpoint: cloud.url,
            kind: "cloud",
            team: "acme",
            store: "file",
            teams: {
              acme: {
                id: "org_acme",
                name: "Acme Inc",
                role: "developer",
                keyId: "key_7f2a",
                keyName: "CLI on macbook-air.local (2026-12-15, 4k7f)",
                store: "file",
                token: FAKE_KEY,
              },
            },
          },
        },
      }),
    );
    const env = {
      SPROUTBOAT_CONFIG_DIR: config,
      SPROUTBOAT_API_URL: "",
      SPROUTBOAT_PROFILE: "",
      SPROUTBOAT_INSECURE_STORAGE: "1",
    };
    try {
      const query = ["--remote", "--command", "SELECT 1 AS one"];
      for (const args of [
        ["d1", "execute", "DB", ...query, "--profile", name],
        ["--profile", name, "d1", "execute", "DB", ...query],
        ["d1", "execute", "DB", ...query, `--profile=${name}`],
      ]) {
        const run = await cli(dir, args, env);
        expect(run.stderr).not.toContain("--profile");
        expect(run.code, run.stderr).toBe(0);
      }
      // The project is found by -c and by --cwd from anywhere, and the command works on it.
      const byConfig = await cli(
        elsewhere,
        [
          "d1",
          "execute",
          "DB",
          "-c",
          join(dir, "sproutboat.jsonc"),
          "--remote",
          "--command",
          "SELECT 1",
          "--profile",
          name,
        ],
        env,
      );
      expect(byConfig.code, byConfig.stderr).toBe(0);
      const byCwd = await cli(elsewhere, ["--cwd", dir, "d1", "migrations", "list", "DB", "--profile", name], env);
      expect(byCwd.stderr).not.toContain("no sproutboat.jsonc");
      // An unknown profile is refused before anything runs.
      const unknown = await cli(
        dir,
        ["d1", "execute", "DB", "--remote", "--command", "SELECT 1", "--profile", "nope"],
        env,
      );
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain('no profile named "nope"');
    } finally {
      cloud.stop();
    }
  });
});
