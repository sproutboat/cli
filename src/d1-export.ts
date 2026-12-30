import type { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { CloudError } from "./cloud";
import { quoteIdentifier, type D1Flags } from "./d1-cli";

export const EXPORT_USAGE =
  "d1 export <database> --output <file> [--table <name>] [--no-data | --no-schema] [--local] [--persist-to <dir>] [--json]";

type SchemaEntry = { type: string; name: string; sql: string; kind: string };
type Write = (sql: string) => void;

function writeRows(db: Database, table: string, write: Write) {
  // table_info omits generated columns. Let SQLite quote each value before an integer can lose precision in JS.
  const columns = db
    .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?) ORDER BY cid")
    .all(table)
    .map(({ name }) => quoteIdentifier(name));
  const values = columns.map(
    (column, i) =>
      // quote() stops at the first NUL in text.
      `CASE WHEN typeof(${column}) = 'text' AND instr(${column}, char(0)) > 0
      THEN 'CAST(' || quote(CAST(${column} AS BLOB)) || ' AS TEXT)' ELSE quote(${column}) END AS c${i}`,
  );
  const name = quoteIdentifier(table);
  const insert = `INSERT INTO ${name} (${columns.join(", ")}) VALUES`;
  const query = db.query<Record<string, string>, []>(`SELECT ${values.join(", ")} FROM ${name}`);
  let count = 0;
  for (const row of query.iterate()) {
    write(`${insert} (${columns.map((_, i) => row[`c${i}`]).join(", ")})`);
    count++;
  }
  return count;
}

function dump(db: Database, flags: D1Flags, write: Write) {
  db.run("PRAGMA busy_timeout = 5000");
  db.run("BEGIN");
  const schema = db
    .query<SchemaEntry, [string | null]>(`
    SELECT s.type, s.name, s.sql, t.type AS kind
    FROM sqlite_schema s JOIN pragma_table_list t ON t.schema='main' AND t.name=s.tbl_name
    WHERE s.sql IS NOT NULL AND s.name NOT GLOB 'sqlite_*'
      AND (?1 IS NULL OR s.tbl_name = ?1 COLLATE NOCASE)
    ORDER BY s.rowid`)
    .all(flags.table ?? null);
  const tables = schema.filter((entry) => entry.type === "table");
  if (flags.table !== undefined && tables.length === 0)
    throw new CloudError(`no table named "${flags.table}" in the local database`);
  if (tables.some((table) => table.kind !== "table"))
    throw new CloudError(
      "d1 export cannot dump virtual tables or their shadow tables. Select a regular table with --table",
    );
  // execute --file starts its own transaction. Tables may reference others that are populated later.
  write("PRAGMA defer_foreign_keys = ON");
  if (!flags.noSchema) for (const table of tables) write(table.sql);
  let rows = 0;
  if (!flags.noData) {
    for (const table of tables) rows += writeRows(db, table.name, write);
    // Deleted rows can leave the AUTOINCREMENT sequence higher than the largest surviving id.
    if (db.query("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get()) {
      const sequences = db.query<{ name: string; seq: string }, [string | null]>(
        "SELECT quote(name) AS name, quote(seq) AS seq FROM sqlite_sequence WHERE ?1 IS NULL OR name = ?1 COLLATE NOCASE",
      );
      for (const { name, seq } of sequences.iterate(flags.table ?? null)) {
        write(`DELETE FROM sqlite_sequence WHERE name=${name}`);
        write(`INSERT INTO sqlite_sequence(name,seq) VALUES (${name},${seq})`);
      }
    }
  }
  if (!flags.noSchema) {
    for (const entry of schema) if (entry.type !== "table") write(entry.sql);
  }
  db.run("COMMIT");
  return { tables: tables.length, rows };
}

export async function exportD1(path: string, output: string, flags: D1Flags) {
  const { Database } = await import("bun:sqlite");
  try {
    const source = realpathSync(path);
    const target = join(realpathSync(dirname(output)), basename(output));
    const destination = existsSync(target) ? realpathSync(target) : target;
    if (["", "-wal", "-shm", "-journal"].some((suffix) => relative(source + suffix, destination) === ""))
      throw new CloudError("--output cannot replace the database or its journal files");
    using db = new Database(source, { readonly: true });
    const temporary = `${target}.tmp-${crypto.randomUUID()}`;
    const fd = openSync(temporary, "wx", 0o600);
    try {
      let result;
      try {
        result = dump(db, flags, (sql) => writeFileSync(fd, `${sql};\n`));
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, target);
      return { output, ...result };
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  } catch (error) {
    if (error instanceof CloudError) throw error;
    const reason = error instanceof Error && "code" in error ? ` (${error.code})` : "";
    throw new CloudError(
      `Could not export the local database at ${path} to ${output}${reason}. Check the database and output directory.`,
    );
  }
}
