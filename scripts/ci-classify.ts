/**
 * Classifies a pull request's diff for ci.yml: `code=false` is documentation only, `light=true` a version bump only. Anything else,
 * an empty diff and any change under .github/ is code. Rules and reasons: the `changes` job in ci.yml.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

export interface Rules {
  /** Documentation only: nothing builds or tests on it. */
  docs: RegExp | null;
  /** Files with no effect on a build or test: changelog entries and changesets. */
  free: RegExp;
  /** Generated from package.json, and checked against it by a test that the light `check` still runs. */
  verified: RegExp | null;
  /** package.json files of this repository's packages (the root and the workspaces). */
  manifests: RegExp;
  lockfile: string;
  /** Count a pin to a package of this repository as part of a version bump: the package's version changes and the pin moves to it. */
  selfPins: boolean;
}

/** Where the files come from: git in CI, a map in the tests. */
export interface Source {
  /** Every path of the tree at `rev`. */
  list(rev: string): string[];
  /** The file at `rev`, or null when it does not exist there. */
  read(rev: string, path: string): string | null;
}

/** The version of every package of this repository, before and after the change. */
interface Own {
  base: Map<string, string>;
  head: Map<string, string>;
}

export type Kind = "docs" | "light" | "code";

export interface FileVerdict {
  path: string;
  kind: Kind;
  why: string;
}

export interface Verdict {
  code: boolean;
  light: boolean;
  files: FileVerdict[];
}

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

type Deps = Partial<Record<string, string>>;

/** A package.json, or one entry of bun.lock's `workspaces`: only the fields this file reads are typed. */
interface Manifest {
  name?: string;
  version?: string;
  dependencies?: Deps;
  devDependencies?: Deps;
  peerDependencies?: Deps;
  optionalDependencies?: Deps;
}

interface Lockfile {
  workspaces?: Partial<Record<string, Manifest>>;
}

function parse<T extends object>(text: string | null, jsonc: boolean): T | null {
  if (text === null) return null;
  try {
    // SAFETY: only the typed fields are read, and each is compared with the other side's, so a different shape reads as a change (code).
    const value = (jsonc ? Bun.JSONC.parse(text) : JSON.parse(text)) as T | null;
    return value && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** name -> version of every package of this repository, at `rev`. */
function ownVersions(source: Source, rules: Rules, rev: string): Map<string, string> {
  const own = new Map<string, string>();
  for (const path of source.list(rev)) {
    if (!rules.manifests.test(path)) continue;
    const manifest = parse<Manifest>(source.read(rev, path), false);
    if (manifest?.name && manifest.version) own.set(manifest.name, manifest.version);
  }
  return own;
}

function isSelfPin(
  name: string,
  before: string | undefined,
  after: string | undefined,
  own: Own,
  rules: Rules,
): boolean {
  if (!rules.selfPins || !before || !after) return false;
  const was = own.base.get(name);
  const now = own.head.get(name);
  if (was === undefined || now === undefined || was === now) return false;
  const form = /^([~^]?)\d+\.\d+\.\d+(?:-rc\.\d+)?$/.exec(before);
  return form !== null && after === form[1] + now;
}

/**
 * Two manifests (a package.json, or one entry of bun.lock's `workspaces`) that differ only in their `version` and in pins to
 * packages of this repository. Compares the two after removing exactly those.
 */
function sameBesidesVersion(base: Manifest, head: Manifest, own: Own, rules: Rules): boolean {
  const a = structuredClone(base);
  const b = structuredClone(head);
  if (a.version !== undefined && b.version !== undefined) {
    delete a.version;
    delete b.version;
  }
  for (const field of DEP_FIELDS) {
    const x = a[field];
    const y = b[field];
    if (!x || !y) continue;
    for (const name of Object.keys(x)) {
      if (name in y && x[name] !== y[name] && isSelfPin(name, x[name], y[name], own, rules)) {
        x[name] = "<own>";
        y[name] = "<own>";
      }
    }
  }
  return isDeepStrictEqual(a, b);
}

function lockfileIsVersionOnly(base: Lockfile, head: Lockfile, own: Own, rules: Rules): boolean {
  const { workspaces: baseWorkspaces, ...baseRest } = base;
  const { workspaces: headWorkspaces, ...headRest } = head;
  if (!isDeepStrictEqual(baseRest, headRest)) return false;
  if (!baseWorkspaces || !headWorkspaces) return false;
  const keys = Object.keys(baseWorkspaces);
  if (!isDeepStrictEqual([...keys].sort(), Object.keys(headWorkspaces).sort())) return false;
  return keys.every((key) => {
    const x = baseWorkspaces[key];
    const y = headWorkspaces[key];
    return x !== undefined && y !== undefined && sameBesidesVersion(x, y, own, rules);
  });
}

export function classify(files: string[], base: string, head: string, source: Source, rules: Rules): Verdict {
  if (files.length === 0) return { code: true, light: false, files: [] };
  let own: Own | undefined;
  const ownVersionsOf = () =>
    (own ??= { base: ownVersions(source, rules, base), head: ownVersions(source, rules, head) });
  const verdicts: FileVerdict[] = files.map((path): FileVerdict => {
    if (path.startsWith(".github/")) return { path, kind: "code", why: "a workflow or CI script changes what CI does" };
    if (rules.docs?.test(path)) return { path, kind: "docs", why: "documentation only" };
    if (rules.free.test(path)) return { path, kind: "light", why: "changelog or changeset entry" };
    if (rules.verified?.test(path))
      return { path, kind: "light", why: "generated from package.json; a test checks it" };
    if (rules.manifests.test(path)) {
      const before = parse<Manifest>(source.read(base, path), false);
      const after = parse<Manifest>(source.read(head, path), false);
      if (!before || !after) return { path, kind: "code", why: "added, removed or not valid JSON" };
      return sameBesidesVersion(before, after, ownVersionsOf(), rules)
        ? { path, kind: "light", why: "only the version (and pins to this repository's own packages) changed" }
        : { path, kind: "code", why: "something besides the version changed" };
    }
    if (path === rules.lockfile) {
      const before = parse<Lockfile>(source.read(base, path), true);
      const after = parse<Lockfile>(source.read(head, path), true);
      if (!before || !after) return { path, kind: "code", why: "added, removed or not readable" };
      return lockfileIsVersionOnly(before, after, ownVersionsOf(), rules)
        ? { path, kind: "light", why: "only workspace version lines changed" }
        : { path, kind: "code", why: "resolved packages or ranges changed" };
    }
    return { path, kind: "code", why: "not a documentation or version file" };
  });
  const allDocs = verdicts.every((v) => v.kind === "docs");
  const noCode = verdicts.every((v) => v.kind !== "code");
  return { code: !allDocs, light: noCode && !allDocs, files: verdicts };
}

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

export const gitSource: Source = {
  list: (rev) => git("ls-tree", "-r", "--name-only", rev).split("\n").filter(Boolean),
  read: (rev, path) => {
    try {
      return execFileSync("git", ["show", `${rev}:${path}`], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  },
};

/** The two revisions a run compares, or null when the event is always code. */
export function revisions(event: string): [string, string] | null {
  if (event === "pull_request") return ["HEAD^1", "HEAD"];
  if (event === "workflow_dispatch") return [git("merge-base", "origin/main", "HEAD").trim(), "HEAD"];
  return null;
}

export const RULES: Rules = {
  // Only files that nothing in the build, the tests or the package reads (the full reasoning is in ci.yml).
  docs: /^((AGENTS|BENCHMARKS|MIGRATION)\.md|docs\/.+\.md|\.claude\/.+\.md)$/,
  free: /^CHANGELOG\.md$/,
  // SURFACE.md is rendered from package.json and the source by src/surface.test.ts, which fails when the file differs.
  verified: /^SURFACE\.md$/,
  manifests: /^(package\.json|(packages|platform-packages|dogfood)\/[^/]+\/package\.json)$/,
  lockfile: "bun.lock",
  selfPins: true,
};

function main() {
  const event = process.env.GITHUB_EVENT_NAME ?? "";
  let verdict: Verdict = { code: true, light: false, files: [] };
  try {
    const revs = revisions(event);
    if (revs) {
      const [base, head] = revs;
      const files = git("diff", "--name-only", "--no-renames", base, head).split("\n").filter(Boolean);
      verdict = classify(files, base, head, gitSource, RULES);
    }
  } catch (error) {
    console.log(`could not read the diff (${error instanceof Error ? error.message : error}): counting it as code`);
  }
  const lines = verdict.files.map((f) => `${f.kind.padEnd(5)} ${f.path}  (${f.why})`);
  const summary = verdict.light
    ? "light change: version and changelog files only, skipped the heavy jobs"
    : verdict.code
      ? "code change: every job runs"
      : "documentation only: every job is skipped";
  console.log([...lines, "", `code=${verdict.code}`, `light=${verdict.light}`, summary].join("\n"));
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `code=${verdict.code}\nlight=${verdict.light}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**${summary}**\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
  }
}

if (import.meta.main) main();
