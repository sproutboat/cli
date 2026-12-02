/**
 * Where the engine keeps account-level resources (a KV namespace, a D1 database, an R2 bucket) that a Worker pins by id.
 * Pure path logic with no Bun-only import, so a host can find a database file (to apply migrations before the Worker runs)
 * without guessing the rule.
 */
import { resolve } from "node:path";

/**
 * The file name stem an id is stored under. Letters, digits, `.`, `_` and `-` stand for themselves; anything else (the `:` in
 * Alchemy's `dev:<uuid>`, a `/`) is `~<hex code point>~`, and `~` is escaped the same way, so two ids never meet and no id
 * can name a path outside the resource directory. An id that is only dots is escaped too (`.` and `..` are directories).
 */
export function pinnedResourceId(id: string): string {
  if (id === "") throw new TypeError("a pinned resource id cannot be empty");
  let out = "";
  for (const char of id) out += /[A-Za-z0-9._-]/.test(char) ? char : `~${char.codePointAt(0)!.toString(16)}~`;
  return /^\.+$/.test(out) ? out.replace(/\./g, "~2e~") : out;
}

/** The directory every worker of one engine shares for resources pinned by id: `<stateDir>/resources`. */
export function resourceDirectory(stateDir: string): string {
  return resolve(stateDir, "resources");
}

/**
 * The SQLite file behind a pinned KV namespace, D1 database or R2 bucket, for the id as the Worker's metadata carries it.
 * D1 migrations are applied to this file; the broker opens the same one.
 */
export function resourceFile(stateDir: string, id: string): string {
  return resolve(resourceDirectory(stateDir), `${pinnedResourceId(id)}.sqlite`);
}
