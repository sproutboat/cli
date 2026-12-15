import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareMigrationPaths, migrationFiles, migrationsGlob, nextMigrationNumber, parseD1Flags } from "./d1-cli";

const MAIN = join(import.meta.dir, "main.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "sb-d1-sel-"));
  roots.push(dir);
  return dir;
}

async function cli(dir: string, args: string[]) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: dir,
    env: { ...process.env, NO_COLOR: "1", SPROUTBOAT_NO_UPDATE_CHECK: "1" },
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

function wranglerProject(database: string): string {
  const dir = folder();
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-11-23", "d1_databases": [${database}] }`,
  );
  return dir;
}

describe("which files, in which order (Wrangler 4.161's rules)", () => {
  test("numbers compare as numbers, numbered names come before the others", () => {
    const names = ["10_c.sql", "notnumbered.sql", "2_b.sql", "0001_a.sql", "1_z.sql"];
    expect([...names].sort(compareMigrationPaths)).toEqual([
      "0001_a.sql",
      "1_z.sql",
      "2_b.sql",
      "10_c.sql",
      "notnumbered.sql",
    ]);
  });

  test("only .sql files match: not folders, not dotfiles, not other extensions", () => {
    const dir = folder();
    for (const name of ["0002_b.sql", "0001_a.sql", ".hidden.sql", "notes.md", "0010_c.sql", "9_x.sql"])
      writeFileSync(join(dir, name), "");
    mkdirSync(join(dir, "0003_folder.sql"));
    expect(migrationFiles(dir)).toEqual(["0001_a.sql", "0002_b.sql", "9_x.sql", "0010_c.sql"]);
    expect(nextMigrationNumber(dir)).toBe("0011");
  });

  test("migrations_pattern picks files in sub folders and names them relative to migrations_dir", () => {
    const dir = folder();
    for (const name of ["0001_init", "0002_users", "0010_more"]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "migration.sql"), "");
    }
    writeFileSync(join(dir, "stray.sql"), "");
    const glob = migrationsGlob("db", "db/*/migration.sql", "wrangler.jsonc");
    expect(glob).toBe("*/migration.sql");
    expect(migrationFiles(dir, glob)).toEqual([
      "0001_init/migration.sql",
      "0002_users/migration.sql",
      "0010_more/migration.sql",
    ]);
  });

  test("migrations_pattern needs migrations_dir and has to start with it", () => {
    expect(migrationsGlob(undefined, undefined, "wrangler.jsonc")).toBeUndefined();
    expect(() => migrationsGlob(undefined, "m/*.sql", "wrangler.jsonc")).toThrow("have not set `migrations_dir`");
    expect(() => migrationsGlob("migrations", "other/*.sql", "wrangler.jsonc")).toThrow(
      "must start with `migrations/`",
    );
    expect(migrationsGlob("./migrations/", "migrations/**/*.sql", "wrangler.jsonc")).toBe("**/*.sql");
    expect(migrationsGlob(".", "*.sql", "wrangler.jsonc")).toBe("*.sql");
  });
});

describe("the command line", () => {
  test("migrations_table and migrations_pattern from wrangler.jsonc: the tracking table and the names follow them", async () => {
    const dir = wranglerProject(
      `{ "binding": "DB", "database_name": "hello-db", "database_id": "00000000-0000-0000-0000-000000000000", "migrations_dir": "db", "migrations_pattern": "db/*/migration.sql", "migrations_table": "drizzle_mig" }`,
    );
    for (const name of ["0001_init", "0002_users"]) {
      mkdirSync(join(dir, "db", name), { recursive: true });
      writeFileSync(join(dir, "db", name, "migration.sql"), `CREATE TABLE t_${name.slice(0, 4)} (x);\n`);
    }
    const apply = await cli(dir, ["d1", "migrations", "apply", "hello-db", "--local"]);
    expect(apply.code).toBe(0);
    const db = new Database(join(dir, ".sproutboat/dev/d1/DB.sqlite"), {
      readonly: true,
    });
    expect(db.query('SELECT name FROM "drizzle_mig" ORDER BY id').all()).toEqual([
      { name: "0001_init/migration.sql" },
      { name: "0002_users/migration.sql" },
    ]);
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'd1_migrations'").all()).toEqual([]);
    db.close();
    expect((await cli(dir, ["d1", "migrations", "list", "DB", "--local"])).stdout).toContain("No migrations to apply");
  });

  test("a missing migrations folder is an error naming it, as in Wrangler, not 'nothing to apply'", async () => {
    const dir = wranglerProject(`{ "binding": "DB", "database_name": "hello-db" }`);
    const apply = await cli(dir, ["d1", "migrations", "apply", "DB", "--local"]);
    expect(apply.code).toBe(1);
    expect(apply.stderr).toContain("No migrations present at ");
    expect(apply.stderr).toContain("/migrations. Set `migrations_dir`");
    expect(apply.stderr).toContain("Set `migrations_dir` in your wrangler.jsonc file");
    const typo = wranglerProject(`{ "binding": "DB", "migrations_dir": "migrationz" }`);
    expect((await cli(typo, ["d1", "migrations", "list", "DB", "--local"])).stderr).not.toContain(
      "Set `migrations_dir`",
    );
  });

  test("--sproutd-state applies to <state>/data/<app>/d1/<BINDING>.sqlite", async () => {
    const dir = wranglerProject(`{ "binding": "DB", "database_name": "hello-db" }`);
    mkdirSync(join(dir, "migrations"));
    writeFileSync(join(dir, "migrations/0001_a.sql"), "CREATE TABLE a (x);\n");
    const state = join(dir, "sproutd-state");
    const missing = await cli(dir, ["d1", "migrations", "apply", "DB", "--sproutd-state", state]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("not a sproutd state folder");
    mkdirSync(join(state, "data"), { recursive: true });
    const apply = await cli(dir, ["d1", "migrations", "apply", "DB", "--sproutd-state", state, "--yes"]);
    expect(apply.code).toBe(0);
    expect(apply.stdout).toContain("1 migration applied to hello database DB in");
    expect(existsSync(join(state, "data/hello/d1/DB.sqlite"))).toBe(true);
    expect(existsSync(join(dir, ".sproutboat/dev/d1/DB.sqlite"))).toBe(false);
  });

  test("--host and --sproutd-state refuse what they cannot go with, before anything connects", async () => {
    const dir = wranglerProject(`{ "binding": "DB", "database_name": "hello-db" }`);
    mkdirSync(join(dir, "migrations"));
    const bad = async (args: string[]) => (await cli(dir, args)).stderr;
    expect(await bad(["d1", "migrations", "apply", "DB", "--host", "u@b", "--remote"])).toContain(
      "--host names a sproutd server, so it cannot be combined with --remote",
    );
    expect(await bad(["d1", "migrations", "apply", "DB", "--host", "u@b", "--local", "--persist-to", "x"])).toContain(
      "--local, --persist-to",
    );
    expect(await bad(["d1", "migrations", "apply", "DB", "--host", "u@b", "--sproutd-state", "s"])).toContain(
      "two different servers",
    );
    expect(await bad(["--profile", "p", "d1", "migrations", "list", "DB", "--host", "u@b"])).toContain("--profile");
    expect(await bad(["d1", "execute", "DB", "--command", "SELECT 1", "--host", "u@b"])).toContain("host");
    expect(await bad(["d1", "migrations", "create", "DB", "x", "--host", "u@b"])).toContain("takes no options");
    expect(await bad(["d1", "migrations", "list", "DB", "--verbose"])).toContain("--verbose and -q are for --host");
    expect(await bad(["d1", "migrations", "list", "DB", "--host", "u@b", "--verbose", "-q"])).toContain(
      "cannot be used together",
    );
    expect(await bad(["d1", "migrations", "list", "DB", "--host", "--verbose"])).toContain("needs a value");
    expect(await bad(["d1", "migrations", "list", "DB", "--host", "-bad"])).toContain("is not a host ssh can reach");
    expect(await bad(["d1", "migrations", "list", "DB", "--host=-oProxyCommand=x"])).toContain(
      "is not a host ssh can reach",
    );
  });

  test("the flags parse: --host takes a value, --yes and -q are flags", () => {
    const usage = "d1 migrations apply";
    expect(parseD1Flags(["DB", "--host", "u@b", "-q", "--yes"], usage).flags).toMatchObject({
      host: "u@b",
      quiet: true,
      yes: true,
    });
    expect(parseD1Flags(["DB", "--sproutd-state=/s"], usage).flags.sproutdState).toBe("/s");
  });
});
