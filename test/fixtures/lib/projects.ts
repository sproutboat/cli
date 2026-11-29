/**
 * Which directories hold a Worker that the runners and `src/examples-rules.test.ts` hold to the Workers style: `examples/`,
 * `templates/`, `dogfood/` and the plain-Workers fixtures under `test/fixtures/`. A project's name is its path under its
 * group's directory, prefixed with the group's name unless the group is `examples`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig, type SproutboatConfig } from "../../../src/config";
import { parseWranglerConfig } from "../../../src/wrangler-config";

/** The file that configures a project: its wrangler.jsonc, or the legacy sproutboat.jsonc some examples still use. */
export function configPathOf(dir: string): string | undefined {
  for (const file of ["wrangler.jsonc", "sproutboat.jsonc"]) if (existsSync(join(dir, file))) return join(dir, file);
  return undefined;
}

/** A project's config, normalized, whichever of the two files it has. */
export function loadProjectConfig(
  dir: string,
): { ok: true; value: SproutboatConfig; path: string } | { ok: false; errors: string[] } {
  const path = configPathOf(dir);
  if (!path) return { ok: false, errors: [`no wrangler.jsonc or sproutboat.jsonc in ${dir}`] };
  const text = readFileSync(path, "utf8");
  const parsed = path.endsWith("wrangler.jsonc") ? parseWranglerConfig(text, "wrangler-jsonc") : parseConfig(text);
  return parsed.ok ? { ok: true, value: parsed.value, path } : { ok: false, errors: parsed.errors };
}

export const REPO = join(import.meta.dir, "../../..");
export const EXAMPLES_DIR = join(REPO, "examples");
export const FIXTURES_DIR = join(REPO, "test/fixtures");
export const DOGFOOD_DIR = join(REPO, "dogfood");
export const TEMPLATES_DIR = join(REPO, "templates");

export const STANDARD_FIXTURES: readonly string[] = [
  "cf-cookies",
  "cf-headers",
  "cf-json",
  "cf-post",
  "cf-redirects",
  "request",
  "upload",
];

export type Group = "examples" | "templates" | "dogfood" | "fixtures";
export type Project = { name: string; group: Group; dir: string };

const GROUP_DIRS = {
  examples: EXAMPLES_DIR,
  templates: TEMPLATES_DIR,
  dogfood: DOGFOOD_DIR,
  fixtures: FIXTURES_DIR,
} satisfies Record<Group, string>;

function configDirs(root: string, only?: readonly string[]): string[] {
  const found: string[] = [];
  const visit = (relative: string, depth: number) => {
    const dir = join(root, relative);
    if (configPathOf(dir)) {
      found.push(relative);
      return;
    }
    if (depth === 0 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (relative === "" && only && !only.includes(entry.name)) continue;
      visit(relative ? `${relative}/${entry.name}` : entry.name, depth - 1);
    }
  };
  visit("", 2);
  return found;
}

export function projects(): Project[] {
  const all: Project[] = [];
  for (const relative of configDirs(EXAMPLES_DIR))
    all.push({ name: relative, group: "examples", dir: join(EXAMPLES_DIR, relative) });
  for (const relative of configDirs(TEMPLATES_DIR))
    all.push({ name: `templates/${relative}`, group: "templates", dir: join(TEMPLATES_DIR, relative) });
  for (const relative of configDirs(DOGFOOD_DIR))
    all.push({ name: `dogfood/${relative}`, group: "dogfood", dir: join(DOGFOOD_DIR, relative) });
  for (const relative of configDirs(FIXTURES_DIR, STANDARD_FIXTURES))
    all.push({ name: `fixtures/${relative}`, group: "fixtures", dir: join(FIXTURES_DIR, relative) });
  return all.sort((a, b) => a.name.localeCompare(b.name));
}

export const projectNames = (): string[] => projects().map((project) => project.name);

export function projectDir(name: string): string {
  const found = projects().find((project) => project.name === name);
  if (!found) throw new Error(`no such project: ${name}`);
  return found.dir;
}

export const groupRoots = (): string[] => Object.values(GROUP_DIRS);
