/**
 * `sproutboat d1 execute` and `d1 migrations create|list|apply`, with Wrangler's semantics: the local database `dev` uses
 * unless --remote, migrations are numbered .sql files recorded in `d1_migrations`, each with its tracking row in one transaction.
 * Both targets run the same `Runner`; the remote one posts to the Cloud's `POST /v1/apps/<app>/d1/<BINDING>/query`.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import type { SproutboatConfig } from "./config";
import { CloudError } from "./cloud";
import { isBoolean, isSafeInteger, isString, jsonObject, type JsonObject, type JsonValue } from "./json";
import { dataErrorMessage } from "./data-errors";
import { splitSql } from "./sql-split";
import { bold, dim, ok, rose } from "./style";
import { renderTable, unknownArguments } from "./wrangler-output";

export type Statement = { sql: string; params?: (string | number | boolean | null)[] };
export type StatementResult = { results: JsonObject[]; success: boolean; meta: JsonObject };

export type Runner = { label: string; run(statements: Statement[]): Promise<StatementResult[]> };

export class D1QueryError extends CloudError {
  constructor(
    message: string,
    readonly statement?: number,
  ) {
    super(message);
  }
}

export const D1_SQL_MAX_BYTES = 4 * 1024 * 1024;
export const MIGRATIONS_TABLE = "d1_migrations";
export const DEFAULT_MIGRATIONS_DIR = "migrations";

export type D1Flags = {
  command?: string;
  file?: string;
  output?: string;
  table?: string;
  noData?: boolean;
  noSchema?: boolean;
  json: boolean;
  local: boolean;
  remote: boolean;
  persistTo?: string;
  yes: boolean;
  account?: string;
  /** `d1 migrations list | apply` against the sproutd server at this ssh address. */
  host?: string;
  /** `d1 migrations list | apply` against a sproutd state folder on this machine. */
  sproutdState?: string;
  /** Output of `--host`: more detail, or errors and the last line only. */
  verbose?: boolean;
  quiet?: boolean;
};

export class D1UsageError extends Error {
  constructor(
    message: string,
    readonly usage: string,
  ) {
    super(message);
  }
}

/** `deferConflict`: `d1 execute` reports --local with --remote itself, after its location line, as Wrangler does. */
export function parseD1Flags(args: readonly string[], usage: string, deferConflict = false) {
  const flags: D1Flags = { json: false, local: false, remote: false, yes: false };
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    const inline = equals > 0 ? arg.slice(equals + 1) : undefined;
    const noValue = () => {
      if (inline !== undefined) throw new D1UsageError(`${name} takes no value`, usage);
    };
    const value = () => {
      const next = inline ?? args[(index += 1)];
      if (next === undefined || (inline === undefined && next.startsWith("--")))
        throw new D1UsageError(`${name} needs a value`, usage);
      return next;
    };
    switch (name) {
      case "--json":
        noValue();
        flags.json = true;
        break;
      case "--local":
        noValue();
        flags.local = true;
        break;
      case "--remote":
        noValue();
        flags.remote = true;
        break;
      case "--yes":
      case "-y":
        noValue();
        flags.yes = true;
        break;
      case "--command":
        flags.command = value();
        break;
      case "--file":
        flags.file = value();
        break;
      case "--output":
        flags.output = value();
        break;
      case "--table":
        if (flags.table !== undefined) throw new D1UsageError("choose one --table per export", usage);
        flags.table = value();
        break;
      case "--no-data":
        noValue();
        flags.noData = true;
        break;
      case "--no-schema":
        noValue();
        flags.noSchema = true;
        break;
      case "--persist-to":
        flags.persistTo = value();
        break;
      case "--account":
        flags.account = value();
        break;
      case "--host":
        flags.host = value();
        break;
      case "--verbose":
        noValue();
        flags.verbose = true;
        break;
      case "--quiet":
      case "-q":
        noValue();
        flags.quiet = true;
        break;
      case "--sproutd-state":
        flags.sproutdState = value();
        break;
      default:
        if (arg.startsWith("-")) throw new D1UsageError(unknownArguments([name]), usage);
        positional.push(arg);
    }
  }
  if (flags.local && flags.remote && !deferConflict)
    throw new D1UsageError("Error: can't use --local and --remote at the same time", usage);
  if (flags.persistTo !== undefined && flags.remote)
    throw new D1UsageError("--persist-to is for the local database; drop --remote", usage);
  if (flags.host !== undefined && flags.sproutdState !== undefined)
    throw new D1UsageError("--host and --sproutd-state name two different servers: use one", usage);
  if (flags.verbose && flags.quiet)
    throw new D1UsageError("--verbose and -q cannot be used together: one adds detail, the other removes it", usage);
  if ((flags.verbose || flags.quiet) && flags.host === undefined)
    throw new D1UsageError("--verbose and -q are for --host: they set how much a server run says", usage);
  const server = flags.host !== undefined ? "--host" : flags.sproutdState !== undefined ? "--sproutd-state" : undefined;
  if (server !== undefined) {
    const clash = [
      flags.local ? "--local" : undefined,
      flags.remote ? "--remote" : undefined,
      flags.persistTo !== undefined ? "--persist-to" : undefined,
      flags.account !== undefined ? "--account" : undefined,
    ].filter((name): name is string => name !== undefined);
    if (clash.length > 0)
      throw new D1UsageError(
        `${server} names a sproutd server, so it cannot be combined with ${clash.join(", ")}: ${
          server === "--host"
            ? "the database is on that box, not local or on a Cloud"
            : "the state folder is the database"
        }`,
        usage,
      );
  }
  return { positional, flags };
}

export type D1Binding = { binding: string; resourceId?: string };

export function d1Bindings(config: SproutboatConfig): D1Binding[] {
  return (config.d1_databases ?? []).map((entry) =>
    isString(entry) ? { binding: entry } : { binding: entry.binding, resourceId: entry.id },
  );
}

/** `<database>` is a binding name, or the `database_name` of a wrangler.jsonc entry (Wrangler's argument). */
export function pickBinding(config: SproutboatConfig, database: string, names: Record<string, string> = {}): D1Binding {
  const all = d1Bindings(config);
  const found =
    all.find((entry) => entry.binding === database) ?? all.find((entry) => entry.binding === names[database]);
  if (found) return found;
  throw new CloudError(
    all.length === 0
      ? `the config has no d1_databases, so there is no database "${database}" (add one with "binding": "${database}" to d1_databases)`
      : `no D1 binding "${database}" in the config (it has: ${all.map((entry) => entry.binding).join(", ")})`,
  );
}

export function localDatabasePath(projectDir: string, binding: D1Binding, persistTo?: string): string {
  const state = resolve(projectDir, persistTo ?? ".sproutboat/dev");
  return binding.resourceId
    ? resolve(state, "resources", `${binding.resourceId}.sqlite`)
    : resolve(state, "d1", `${binding.binding}.sqlite`);
}

export function localRunner(path: string, label = `local database ${path}`): Runner {
  return {
    label,
    async run(statements) {
      const { Database } = await import("bun:sqlite");
      mkdirSync(resolve(path, ".."), { recursive: true });
      const db = new Database(path, { create: true });
      const results: StatementResult[] = [];
      let index = 0;
      try {
        db.run("PRAGMA busy_timeout = 5000");
        db.run("BEGIN IMMEDIATE");
        for (const [at, entry] of statements.entries()) {
          index = at;
          const parts = entry.params === undefined ? splitSql(entry.sql) : [entry.sql];
          for (const sql of parts) {
            const started = performance.now();
            const query = db.query(sql);
            const bound = (entry.params ?? []).map((param) => (isBoolean(param) ? Number(param) : param));
            // SAFETY: bun:sqlite returns each row as a plain object keyed by column name, holding SQLite values (numbers, strings, null).
            const rows = query.columnNames.length > 0 ? (query.all(...bound) as JsonObject[]) : [];
            if (query.columnNames.length === 0) query.run(...bound);
            results.push({
              results: rows,
              success: true,
              // Wrangler's local D1 reports the duration alone.
              meta: { duration: Math.round(performance.now() - started) },
            });
          }
        }
        db.run("COMMIT");
      } catch (error) {
        try {
          db.run("ROLLBACK");
        } catch {
          // no transaction left to roll back
        }
        throw new D1QueryError(error instanceof Error ? error.message : String(error), index);
      } finally {
        db.close();
      }
      return results;
    },
  };
}

export type Reply = { status: number; body?: JsonObject; headers?: Headers };

/** A remote database through `send`. */
export function remoteRunner(options: {
  label: string;
  project: string;
  binding: string;
  send: (body: { statements: Statement[]; transaction: true }) => Promise<Reply>;
}): Runner {
  const { project, binding } = options;
  return {
    label: options.label,
    async run(statements) {
      const reply = await options.send({ statements, transaction: true });
      const body = reply.body;
      const message = isString(body?.error) ? body.error : `HTTP ${reply.status}`;
      if (reply.status === 404) {
        if (body?.reason === "no-database")
          throw new CloudError(
            `${project} has no D1 database "${binding}" on its host yet; a database exists once the deployed app has used it`,
          );
        throw new CloudError(
          `${project} is not deployed yet, so it has no database: run \`sproutboat deploy\` first, or use --local`,
        );
      }
      if (reply.status === 400 && body?.reason === "sql-error")
        throw new D1QueryError(message, isSafeInteger(body.statement) ? body.statement : undefined);
      if (reply.status !== 200) {
        const explained = dataErrorMessage(reply, {
          project,
          product: "D1",
          noun: "database",
          name: binding,
          write: true,
        });
        throw new CloudError(explained ?? message);
      }
      const list = Array.isArray(body?.results) ? body.results : [];
      return list.map((entry) => {
        const item = jsonObject(entry);
        return {
          results: Array.isArray(item?.results)
            ? item.results.flatMap((row) => {
                const parsed = jsonObject(row);
                return parsed ? [parsed] : [];
              })
            : [],
          success: item?.success !== false,
          meta: jsonObject(item?.meta ?? null) ?? {},
        };
      });
    },
  };
}

export type D1Io = {
  log(line: string): void;
  /** True in a terminal: a remote file asks first, and stdout shows a table instead of JSON. */
  interactive: boolean;
  /** Whether stdout is a terminal: Wrangler shows a table there and JSON everywhere else. */
  tty: boolean;
  confirm(question: string): Promise<boolean>;
  /** The lines of `d1 migrations list | apply`, where the caller has a style of its own. */
  report?: MigrationReport;
};

export function formatTable(rows: JsonObject[]): string {
  if (rows.length === 0) return dim("(no rows)");
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cell = (value: JsonValue | undefined) =>
    value === null || value === undefined ? "NULL" : isString(value) ? value : JSON.stringify(value);
  const widths = columns.map((column) => Math.max(column.length, ...rows.map((row) => cell(row[column]).length)));
  const line = (values: string[]) =>
    values
      .map((value, at) => value.padEnd(widths[at]!))
      .join("  ")
      .trimEnd();
  return [
    bold(line(columns)),
    dim(widths.map((width) => "─".repeat(width)).join("  ")),
    ...rows.map((row) => line(columns.map((column) => cell(row[column])))),
  ].join("\n");
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export const EXECUTE_USAGE =
  "d1 execute <database> (--command <sql> | --file <path>) [--json] [--local | --remote] [--persist-to <dir>] [--yes]";

/** The database as Wrangler's lines name it: as typed, with its id (a binding that pins none shows its binding name), and where a local one lives. */
export type ExecuteTarget = { name: string; id: string; directory: string };

export type ExecuteInput = {
  flags: D1Flags;
  runner: Runner;
  target: ExecuteTarget;
  remote: boolean;
  io: D1Io;
  cwd: string;
};

const MISSING_SQL =
  'Missing required option --command or --file. Provide a SQL command inline with --command="<SQL>", or a path to a SQL file with --file=<path>.';

/**
 * `d1 execute`, printing what Wrangler 4.170.0 prints: with --json only the JSON (an error is `{ "error": { "text" } }`),
 * otherwise a few progress lines and then JSON, or in a terminal a table per result that has rows.
 */
export async function executeSql(input: ExecuteInput): Promise<StatementResult[]> {
  const { flags, runner, io, remote, target } = input;
  const say = (line: string) => {
    if (!flags.json) io.log(line);
  };
  if (flags.command !== undefined && flags.file !== undefined)
    throw new CloudError("Error: can't provide both --command and --file.");
  if (!flags.command && flags.file === undefined) throw new CloudError(MISSING_SQL);
  if (flags.local && flags.remote) throw new CloudError("Error: can't use --local and --remote at the same time");
  let sql = flags.command ?? "";
  if (flags.file !== undefined) {
    const path = resolve(input.cwd, flags.file);
    if (!existsSync(path) || !statSync(path).isFile())
      throw new CloudError(`Unable to read SQL text file "${flags.file}". Please check the file path and try again.`);
    sql = readFileSync(path, "utf8");
  }
  if (splitSql(sql).length === 0)
    throw new CloudError(flags.file !== undefined ? `${flags.file} holds no SQL` : "--command holds no SQL");
  if (remote && Buffer.byteLength(sql) > D1_SQL_MAX_BYTES)
    throw new CloudError(
      `the SQL is ${(Buffer.byteLength(sql) / 1048576).toFixed(1)} MiB; a remote request may carry at most 4 MiB, so split the file`,
    );
  if (remote && flags.file !== undefined && io.interactive && !flags.yes) {
    if (!(await io.confirm(`About to run ${flags.file} on ${runner.label} as one transaction. Ok to proceed?`)))
      throw new CloudError("cancelled");
  }
  if (remote) {
    say(`🌀 Executing on remote database ${target.name} (${target.id}):`);
    say("🌀 To execute on your local development database, remove the --remote flag from your sproutboat command.");
  } else {
    say(`🌀 Executing on local database ${target.name} (${target.id}) from ${target.directory}:`);
    say("🌀 To execute on your remote database, add a --remote flag to your sproutboat command.");
  }
  const results = await runner.run([{ sql }]);
  if (remote) {
    const duration = results.reduce((sum, result) => sum + (Number(result.meta.duration) || 0), 0);
    say(`🚣 Executed ${results.length === 1 ? "1 command" : `${results.length} commands`} in ${duration.toFixed(2)}ms`);
  } else if (results.every((result) => result.success))
    say(`🚣 ${plural(results.length, "command")} executed successfully.`);
  if (io.tty && !flags.json) {
    for (const result of results)
      if (result.results.length > 0)
        io.log(
          renderTable(
            result.results.map((row) =>
              Object.fromEntries(Object.entries(row).map(([key, value]) => [key, String(value)])),
            ),
          ),
        );
  } else io.log(JSON.stringify(results, null, 2));
  return results;
}

const normalizeRelative = (path: string) => {
  const normalized = posix.normalize(path.replaceAll("\\", "/"));
  return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
};

const leadingNumber = (segment: string) => Number.parseInt(segment.split("_")[0]!, 10);

/** Wrangler's order: by the leading number of each path segment (so 2_ before 10_), numbered names before the others, then by text. */
export function compareMigrationPaths(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  for (let at = 0; at < Math.min(left.length, right.length); at += 1) {
    const x = left[at]!;
    const y = right[at]!;
    const [m, n] = [leadingNumber(x), leadingNumber(y)];
    if (m !== n) {
      if (Number.isFinite(m) && Number.isFinite(n)) return m - n;
      if (Number.isFinite(m)) return -1;
      if (Number.isFinite(n)) return 1;
    }
    if (x !== y) return x < y ? -1 : 1;
  }
  return left.length - right.length;
}

/**
 * The glob that picks the migration files, relative to the migrations folder: Wrangler's `migrations_pattern` without the folder
 * prefix it has to start with, which needs `migrations_dir` set (`undefined`: every .sql file in the folder).
 */
export function migrationsGlob(
  dirRaw: string | undefined,
  patternRaw: string | undefined,
  configFile: string,
): string | undefined {
  if (patternRaw === undefined) return undefined;
  if (dirRaw === undefined)
    throw new CloudError(
      `You have set \`migrations_pattern: "${patternRaw}"\` in your ${configFile} file but have not set \`migrations_dir\` for this D1 binding.\n\nWhen \`migrations_pattern\` is set, \`migrations_dir\` must also be set, and \`migrations_pattern\` must start with \`\${migrations_dir}/\`. Add a \`migrations_dir\` entry to your ${configFile} file (for example, \`"migrations_dir": "migrations"\`).`,
    );
  const dir = normalizeRelative(dirRaw);
  const pattern = normalizeRelative(patternRaw);
  if (dir === ".") return pattern;
  if (!pattern.startsWith(`${dir}/`))
    throw new CloudError(
      `The configured \`migrations_pattern: "${patternRaw}"\` in your ${configFile} file must start with \`${dir}/\` to match \`"migrations_dir": "${dir}"\`.\n\nEither change \`migrations_pattern\` so it starts with \`${dir}/\` (for example, \`"${dir}/*.sql"\`), or change \`migrations_dir\` to match the start of your pattern.`,
    );
  return pattern.slice(dir.length + 1);
}

/** The migration files under `dir` that `glob` matches (default `*.sql`), as names relative to it, in Wrangler's order. Dotfiles and folders do not match. */
export function migrationFiles(dir: string, glob = "*.sql"): string[] {
  if (!existsSync(dir)) return [];
  return [...new Bun.Glob(glob).scanSync({ cwd: dir, onlyFiles: true, dot: false })]
    .map((name) => name.replaceAll("\\", "/"))
    .sort(compareMigrationPaths);
}

export type MigrationsOptions = {
  /** Wrangler's `migrations_pattern`, from `migrationsGlob`. */
  glob?: string;
  /** Wrangler's `migrations_table`. */
  table?: string;
};

/** Wrangler refuses a missing folder, so a typo in `migrations_dir` is not read as "nothing to apply". */
export function requireMigrationsFolder(dir: string, configured: boolean, configFile: string): void {
  if (existsSync(dir)) return;
  throw new CloudError(
    `No migrations present at ${dir}.${configured ? "" : ` Set \`migrations_dir\` in your ${configFile} file to choose a different path.`}`,
  );
}

/** The next number: one past the highest leading number in the folder, four digits (Wrangler starts at 0001). */
export function nextMigrationNumber(dir: string, glob?: string): string {
  const highest = migrationFiles(dir, glob)
    .map(leadingNumber)
    .filter(Number.isFinite)
    .reduce((max, value) => Math.max(max, value), 0);
  return String(highest + 1).padStart(4, "0");
}

export const CREATE_USAGE = "d1 migrations create <database> <name>";
export const LIST_USAGE =
  "d1 migrations list <database> [--local | --remote | --host <user@box> | --sproutd-state <dir>] [--persist-to <dir>]";
export const APPLY_USAGE =
  "d1 migrations apply <database> [--local | --remote | --host <user@box> | --sproutd-state <dir>] [--persist-to <dir>] [--yes]";

export async function createMigration(
  dir: string,
  message: string,
  io: D1Io,
  now = new Date(),
  glob?: string,
): Promise<string> {
  if (message.trim() === "") throw new D1UsageError("the migration needs a name", CREATE_USAGE);
  if (!existsSync(dir)) {
    if (io.interactive && !(await io.confirm(`No migrations folder found. Ok to create ${dir}?`)))
      throw new CloudError("cancelled");
    mkdirSync(dir, { recursive: true });
  }
  const number = nextMigrationNumber(dir, glob);
  const name = `${number}_${message.trim().replace(/\s+/g, "_")}.sql`;
  const path = resolve(dir, name);
  if (existsSync(path)) throw new CloudError(`${name} already exists`);
  writeFileSync(path, `-- Migration number: ${number} \t ${now.toISOString()}\n`);
  io.log(ok(`Created migration ${bold(name)}`));
  io.log(`${dim("edit it here:")} ${path}`);
  return name;
}

export const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

export const createMigrationsTableSql = (
  table = MIGRATIONS_TABLE,
) => `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(table)} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
)`;

export async function appliedMigrations(runner: Runner, table = MIGRATIONS_TABLE): Promise<string[]> {
  try {
    const [result] = await runner.run([{ sql: `SELECT name FROM ${quoteIdentifier(table)} ORDER BY id` }]);
    return (result?.results ?? []).map((row) => String(row.name));
  } catch (error) {
    if (error instanceof D1QueryError && /no such table/i.test(error.message)) return [];
    throw error;
  }
}

export async function pendingMigrations(
  runner: Runner,
  dir: string,
  options: MigrationsOptions = {},
): Promise<string[]> {
  const applied = new Set(await appliedMigrations(runner, options.table));
  return migrationFiles(dir, options.glob).filter((name) => !applied.has(name));
}

const nameTable = (rows: { name: string; status: string }[]) => formatTable(rows);

/** What a migrations run says, one call per event: the lines of `list` and `apply`. `D1Io.report` swaps them for another style. */
export type MigrationReport = {
  nothing(): void;
  pending(names: string[]): void;
  applied(name: string): void;
  failed(name: string, earlier: string[]): void;
  finished(count: number, label: string): void;
};

export function plainReport(io: D1Io): MigrationReport {
  return {
    nothing: () => io.log(ok("No migrations to apply")),
    pending: (names) => {
      io.log(`Migrations to be applied:`);
      io.log(nameTable(names.map((name) => ({ name, status: "pending" }))));
    },
    applied: (name) => io.log(`${ok(name)}`),
    failed: (name, earlier) => {
      if (earlier.length > 0) io.log(nameTable(earlier.map((applied) => ({ name: applied, status: "applied" }))));
      io.log(`${rose("✗")} ${name} ${rose("failed and was rolled back")}`);
    },
    finished: (count, label) => io.log(ok(`${plural(count, "migration")} applied to ${label}`)),
  };
}

export async function listMigrations(
  runner: Runner,
  dir: string,
  io: D1Io,
  options: MigrationsOptions = {},
): Promise<string[]> {
  const report = io.report ?? plainReport(io);
  const pending = await pendingMigrations(runner, dir, options);
  if (pending.length === 0) report.nothing();
  else report.pending(pending);
  return pending;
}

/**
 * Apply the pending migrations in order. Each runs together with its tracking row in one transaction (so a failure leaves
 * the database as it was before that migration, and the earlier ones applied), and the first failure stops the run.
 * Like Wrangler, a terminal is asked first; anywhere else, and with `--yes`, it goes ahead.
 */
export async function applyMigrations(
  runner: Runner,
  dir: string,
  io: D1Io,
  options: MigrationsOptions = {},
): Promise<string[]> {
  const report = io.report ?? plainReport(io);
  const table = options.table ?? MIGRATIONS_TABLE;
  await runner.run([{ sql: createMigrationsTableSql(table) }]);
  const pending = await pendingMigrations(runner, dir, options);
  if (pending.length === 0) {
    report.nothing();
    return [];
  }
  report.pending(pending);
  if (
    io.interactive &&
    !(await io.confirm(`About to apply ${plural(pending.length, "migration")} to ${runner.label}. Continue?`))
  )
    throw new CloudError("cancelled");
  const done: string[] = [];
  for (const name of pending) {
    const sql = readFileSync(resolve(dir, name), "utf8");
    if (Buffer.byteLength(sql) > D1_SQL_MAX_BYTES)
      throw new CloudError(`${name} is larger than 4 MiB; split it into smaller migrations`);
    try {
      await runner.run([
        { sql: `PRAGMA defer_foreign_keys = true;\n${sql}` },
        { sql: `INSERT INTO ${quoteIdentifier(table)} (name) VALUES (?)`, params: [name] },
      ]);
    } catch (error) {
      report.failed(name, done);
      throw error instanceof D1QueryError
        ? new CloudError(
            `${name}: ${error.message}${done.length ? `\n${plural(done.length, "earlier migration")} stay applied` : ""}`,
          )
        : error;
    }
    done.push(name);
    report.applied(name);
  }
  report.finished(done.length, runner.label);
  return done;
}
