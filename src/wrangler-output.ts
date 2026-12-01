/**
 * The text Wrangler 4.170.0 prints around a storage command, printed byte for byte; its banner, error frame and help
 * dump are left out. `test/wrangler-golden/` holds what Wrangler printed, and `src/wrangler-golden.test.ts` compares.
 */

/** `Resource location: local ` (with its trailing space) and the hint after it, as Wrangler logs them. */
export const LOCAL_LOCATION =
  "Resource location: local \n\nUse --remote if you want to access the remote instance.\n\n";
export const REMOTE_LOCATION = "Resource location: remote \n\n";

export const resourceLocation = (remote: boolean): string => (remote ? REMOTE_LOCATION : LOCAL_LOCATION);

/**
 * Wrangler's `logger.table`: a box-drawn table with one space of padding in every cell, a rule after every row, and
 * every value as a string (`null` is `null`).
 */
export function renderTable(rows: readonly Record<string, string>[]): string {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const widths = columns.map((column) => Math.max(column.length, ...rows.map((row) => (row[column] ?? "").length)) + 2);
  const rule = (left: string, middle: string, right: string) =>
    `${left}${widths.map((width) => "─".repeat(width)).join(middle)}${right}`;
  const line = (cells: string[]) => `│${cells.map((cell, at) => ` ${cell}`.padEnd(widths[at]!)).join("│")}│`;
  const out = [rule("┌", "┬", "┐"), line(columns)];
  for (const row of rows) out.push(rule("├", "┼", "┤"), line(columns.map((column) => row[column] ?? "")));
  out.push(rule("└", "┴", "┘"));
  return out.join("\n");
}

/** yargs' `Unknown argument: limit`; a dashed name is listed twice, as typed and in camelCase (`bogus-flag, bogusFlag`). */
export function unknownArguments(flags: readonly string[]): string {
  const names = flags.flatMap((flag) => {
    const bare = flag.replace(/^-+/, "");
    const camel = bare.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
    return camel === bare ? [bare] : [bare, camel];
  });
  return `Unknown argument${names.length > 1 ? "s" : ""}: ${names.join(", ")}`;
}
