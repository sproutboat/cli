/**
 * A build never leaves its own files where a server serves the app's assets. Up to CLI 0.80.0, the local build of
 * `deploy --host` wrote module.so, build.json, wrangler.jsonc and inputs into the project's dist/, and when dist/ was
 * the assets folder the release carried them there and the box served them.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assetsIgnoreRefusal, type AssetRules } from "./assets";

/** The path with its longest existing part resolved through symlinks, so two spellings of one folder compare equal. */
function realPath(path: string): string {
  let head = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...rest);
    } catch {
      const up = dirname(head);
      if (up === head) return resolve(path);
      rest.unshift(basename(head));
      head = up;
    }
  }
}

/** Whether `path` is the folder `assets` or inside it, symlinks followed: what a server of that folder would serve. */
export function servedWith(assets: string, path: string): boolean {
  const rel = relative(realPath(assets), realPath(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** What a sproutd build writes beside its module. module.so or .module-cache.json marks a folder one was written into. */
const SPROUTD_BUILD_FILES = [
  "module.so",
  ".module-cache.json",
  "build.json",
  "wrangler.jsonc",
  "wrangler.json",
  "inputs",
];

/** The sproutd build files at the top of an assets folder (left by an earlier build), or none. */
export function buildLeftovers(assets: string): string[] {
  if (!existsSync(join(assets, "module.so")) && !existsSync(join(assets, ".module-cache.json"))) return [];
  return SPROUTD_BUILD_FILES.filter((file) => existsSync(join(assets, file)));
}

/** Cloudflare documents 1,000 characters for one `_redirects` declaration. */
const REDIRECT_TARGET_MAX_CHARS = 1000;

/**
 * The first `_redirects` or `_headers` rule a Sproutboat Cloud deploy does not accept, or undefined. Cloud only:
 * on your own server the rules stay as they are.
 */
export function cloudRulesRefusal({ redirects, headers }: AssetRules): string | undefined {
  const long = redirects.find((rule) => rule.to.length > REDIRECT_TARGET_MAX_CHARS);
  if (long !== undefined)
    return `_redirects: the rule from ${clip(long.from)} has a target of ${long.to.length} characters, and Sproutboat Cloud accepts up to ${REDIRECT_TARGET_MAX_CHARS}. Shorten the target`;
  const cookie = headers.find((rule) => rule.set.some(([name]) => name.toLowerCase() === "set-cookie"));
  if (cookie !== undefined)
    return `_headers: the rule for ${clip(cookie.pattern)} sets Set-Cookie, which Sproutboat Cloud does not accept there; set the cookie from your Worker instead`;
  return undefined;
}

const clip = (text: string): string => (text.length > 80 ? `${text.slice(0, 77)}...` : text);

/**
 * Why the assets folder cannot be served as it is, or undefined when it can: it holds the project's .sproutboat/ (builds
 * and the dev data), or the files of a sproutd build an earlier deploy --host or build --target sproutd wrote into it.
 */
export function assetsRefusal(projectDir: string, directory: string): string | undefined {
  const assets = resolve(projectDir, directory);
  if (servedWith(assets, join(projectDir, ".sproutboat")))
    return `assets.directory "${directory}" holds .sproutboat/, where sproutboat keeps its builds and the dev data, and they would be served: point it at a folder that has only the files to serve, such as "public"`;
  const left = buildLeftovers(assets);
  if (left.length > 0)
    return `assets.directory "${directory}" holds ${left.join(", ")}: a sproutd build (an earlier deploy --host, or build --target sproutd) wrote ${left.length === 1 ? "it" : "them"} there, and ${left.length === 1 ? "it" : "they"} would be served. Delete ${left.length === 1 ? "it" : "them"}, then run this again`;
  return assetsIgnoreRefusal(assets);
}
