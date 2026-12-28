// Routing, types and the `_headers`/`_redirects` rules are @sproutboat/assets', which keeps the `./assets` importers and the
// `sproutboat/runtime/assets` export path working. The walk is here: `.assetsignore` is gitignore syntax, as on Cloudflare.
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { contentType, type AssetFiles } from "@sproutboat/assets";
import ignore from "ignore";

export * from "@sproutboat/assets";

/** Whether an `.assetsignore` with this text keeps `path` (posix, relative to the assets root) from being published. */
export function parseAssetsIgnore(text: string): (path: string, isDir: boolean) => boolean {
  // Case is ignored, as in Wrangler. allowRelativePaths: a file named "..." is a file, not a path out of the folder.
  const rules = ignore({ allowRelativePaths: true }).add(text);
  return (path, isDir) => rules.ignores(isDir ? `${path}/` : path);
}

/** Why `dir/.assetsignore` cannot be used, or undefined: read as UTF-16, say, no line would match and every file would go out. */
export function assetsIgnoreRefusal(dir: string): string | undefined {
  const file = join(dir, ".assetsignore");
  if (!existsSync(file)) return undefined;
  const bytes = readFileSync(file);
  if (isUtf8(bytes) && !bytes.includes(0)) return undefined;
  return `${file} must be UTF-8 text without null characters: save it as UTF-8`;
}

function readAssetsIgnore(dir: string): (path: string, isDir: boolean) => boolean {
  const refusal = assetsIgnoreRefusal(dir);
  if (refusal !== undefined) throw new Error(refusal);
  const file = join(dir, ".assetsignore");
  // The decoder drops a byte order mark, which would otherwise be part of the first line.
  return existsSync(file) ? parseAssetsIgnore(new TextDecoder().decode(readFileSync(file))) : () => false;
}

// Never published, whatever `.assetsignore` says. Wrangler has no such list.
const NEVER_UPLOAD = new Set([".git", ".assetsignore", ".DS_Store", "node_modules"]);
const neverUpload = (name: string): boolean =>
  NEVER_UPLOAD.has(name) || name.startsWith(".env") || name.startsWith(".dev.vars");

/** `{ "/path": {hash,size,type} }` for the files under `dir` that are published. Root `_headers`/`_redirects` are config. */
export function walkAssets(dir: string): AssetFiles {
  const out: AssetFiles = {};
  const ignored = readAssetsIgnore(dir);
  const recurse = (abs: string, rel: string): void => {
    for (const ent of readdirSync(abs, { withFileTypes: true })) {
      if (neverUpload(ent.name)) continue;
      const childRel = posix.join(rel, ent.name);
      if (ignored(childRel, ent.isDirectory())) continue;
      if (rel === "" && (ent.name === "_headers" || ent.name === "_redirects")) continue;
      const childAbs = join(abs, ent.name);
      if (ent.isDirectory()) {
        recurse(childAbs, childRel);
        continue;
      }
      if (!ent.isFile()) continue;
      const body = readFileSync(childAbs);
      out[`/${childRel}`] = {
        hash: createHash("sha256").update(body).digest("hex"),
        size: body.byteLength,
        type: contentType(ent.name),
      };
    }
  };
  recurse(dir, "");
  return out;
}
