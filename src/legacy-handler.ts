import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

export type LegacyHandlerFinding = { file: string; bindings: string[] };

const REGEX_AFTER_WORD = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "instanceof",
  "new",
  "delete",
  "void",
  "throw",
  "yield",
  "await",
]);
const REGEX_AFTER_CHAR = "(,=:[!&|?{};+-*%<>~^";
const MAX_FILES = 40;
const MAX_FILE_BYTES = 512 * 1024;
const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", ".jsx", "/index.ts", "/index.js", "/index.mjs"];

/** Blank out comments, strings, regex literals and the text of templates; the code inside `${}` stays. */
export function stripNonCode(source: string): string {
  let out = "";
  let i = 0;
  const templates: number[] = [];
  const lastSignificant = (): string => out.trimEnd().slice(-1);
  const lastWord = (): string => /[A-Za-z_$][\w$]*$/.exec(out.trimEnd())?.[0] ?? "";
  const skipTemplateText = (): void => {
    while (i < source.length) {
      const c = source[i]!;
      if (c === "\\") i += 2;
      else if (c === "`") {
        i++;
        return;
      } else if (c === "$" && source[i + 1] === "{") {
        i += 2;
        templates.push(0);
        out += " ";
        return;
      } else i++;
    }
  };
  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      out += " ";
    } else if (c === "'" || c === '"') {
      i++;
      while (i < source.length && source[i] !== c && source[i] !== "\n") i += source[i] === "\\" ? 2 : 1;
      i++;
      out += " ";
    } else if (c === "`") {
      i++;
      skipTemplateText();
      out += " ";
    } else if (c === "{" && templates.length > 0) {
      templates[templates.length - 1]!++;
      out += c;
      i++;
    } else if (c === "}" && templates.length > 0) {
      if (templates[templates.length - 1] === 0) {
        templates.pop();
        i++;
        skipTemplateText();
        out += " ";
      } else {
        templates[templates.length - 1]!--;
        out += c;
        i++;
      }
    } else if (c === "/") {
      const previous = lastSignificant();
      const mayStartRegex = previous === "" || REGEX_AFTER_CHAR.includes(previous) || REGEX_AFTER_WORD.has(lastWord());
      let j = i + 1;
      let inClass = false;
      let closed = false;
      if (mayStartRegex)
        for (; j < source.length && source[j] !== "\n"; j++) {
          const d = source[j]!;
          if (d === "\\") j++;
          else if (d === "[") inClass = true;
          else if (d === "]") inClass = false;
          else if (d === "/" && !inClass) {
            closed = true;
            break;
          }
        }
      if (closed) {
        i = j + 1;
        while (i < source.length && /[A-Za-z]/.test(source[i]!)) i++;
        out += " ";
      } else {
        out += c;
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const OPEN = new Set(["(", "{", "["]);

function matching(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (OPEN.has(code[i]!)) depth++;
    else if (code[i] === ")" || code[i] === "}" || code[i] === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function enclosingParen(code: string, at: number): number {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const c = code[i]!;
    if (c === ")" || c === "}" || c === "]") depth++;
    else if (OPEN.has(c)) {
      if (depth > 0) depth--;
      else if (c === "(") return i;
    }
  }
  return -1;
}

/** The block a parameter named at `at` is visible in: `"bail"` when the body is an expression or the shape is not one we follow, null when it is no parameter. */
function parameterScope(code: string, at: number): [number, number] | "bail" | null {
  const body = (from: number): [number, number] | "bail" => {
    const start = /^\s*/.exec(code.slice(from))![0].length + from;
    if (code[start] !== "{") return "bail";
    const end = matching(code, start);
    return end === -1 ? "bail" : [start, end];
  };
  const arrow = /^\s*=>/.exec(code.slice(at + 3));
  if (arrow !== null) return body(at + 3 + arrow[0].length);
  const open = enclosingParen(code, at);
  if (open === -1) return null;
  const close = matching(code, open);
  if (close === -1) return null;
  const after = /^\s*(=>|\{|:)/.exec(code.slice(close + 1));
  if (after === null) return null;
  if (after[1] === "=>") return body(close + 1 + after[0].length);
  if (after[1] === "{") return body(close + 1);
  const next = /=>|\{/.exec(code.slice(close + 1 + after[0].length));
  if (next === null) return "bail";
  return body(close + 1 + after[0].length + next.index + (next[0] === "=>" ? 2 : 0));
}

/**
 * The binding names read off a free `env` (env.LIVE gives "LIVE"), or [] when none is read or the file is not clear. A parameter named env hides it
 * inside that function's block; any other use of the word (a declaration, an import, an expression-bodied arrow) is not followed, so the file is left alone.
 */
export function globalEnvUses(source: string): string[] {
  const code = stripNonCode(source);
  const reads: { at: number; name: string | undefined }[] = [];
  const others: number[] = [];
  for (const match of code.matchAll(/(?<![\w$])env(?![\w$])/g)) {
    const at = match.index!;
    if (code[at - 1] === "." && code[at - 2] !== ".") continue;
    const read = /^\s*(\?\.|\.(?!\.)|\[)\s*([A-Za-z_$][\w$]*)?/.exec(code.slice(at + 3, at + 80));
    if (read === null) others.push(at);
    else reads.push({ at, name: read[2] });
  }
  const scopes: [number, number][] = [];
  const defining = new Set<number>();
  for (const at of others) {
    const scope = parameterScope(code, at);
    if (scope === "bail") return [];
    if (scope !== null) {
      scopes.push(scope);
      defining.add(at);
    }
  }
  const inside = (at: number) => scopes.some(([start, end]) => at > start && at < end);
  for (const at of others) if (!defining.has(at) && !inside(at)) return [];
  const names = new Set<string>();
  let free = 0;
  for (const read of reads) {
    if (inside(read.at)) continue;
    free++;
    if (read.name !== undefined) names.add(read.name);
  }
  return free === 0 ? [] : [...names];
}

function importedFiles(source: string, from: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/(?:\bimport|\bexport)\s+(?:[^'"`;]*?\sfrom\s+)?["'](\.{1,2}\/[^"']+)["']/g)) {
    const base = resolve(dirname(from), match[1]!);
    const hit = EXTENSIONS.map((e) => base + e).find((p) => existsSync(p) && statSync(p).isFile());
    if (hit !== undefined) found.push(hit);
  }
  return found;
}

/** Walk the entry file and the relative modules it imports (bounded) and report the first file that reads a free `env`. */
export function scanForGlobalEnv(entry: string, projectDirectory: string): LegacyHandlerFinding | undefined {
  const queue = [entry];
  const seen = new Set<string>();
  while (queue.length > 0 && seen.size < MAX_FILES) {
    const file = queue.shift()!;
    if (seen.has(file) || file.includes("node_modules")) continue;
    seen.add(file);
    let source: string;
    try {
      if (statSync(file).size > MAX_FILE_BYTES) continue;
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const bindings = globalEnvUses(source);
    if (bindings.length > 0) return { file: relative(projectDirectory, file) || file, bindings };
    queue.push(...importedFiles(source, file));
  }
  return undefined;
}

export function legacyHandlerWarning(finding: LegacyHandlerFinding, configFile: string): string[] {
  const shown = finding.bindings.slice(0, 4).map((name) => `env.${name}`);
  const names =
    shown.length > 0 ? ` (${shown.join(", ")}${finding.bindings.length > shown.length ? ", ..." : ""})` : "";
  return [
    `! ${finding.file} reads \`env\` as a global${names}: that is the sproutboat.jsonc style, and ${configFile} runs Workers semantics.`,
    "  A Workers handler is fetch(request, env, ctx): env is its second argument, and binding calls (KV, Durable Objects, fetch) return Promises.",
    "  A handler written for the legacy file expects synchronous results and no env argument, so it can fail on every request here.",
    "  Port it first (take env as the argument, await every binding call), or keep sproutboat.jsonc and deploy with --config sproutboat.jsonc.",
  ];
}

export const ALLOW_LEGACY_ENV_FLAG = "--allow-legacy-env";
export const HANDLER_DOCS = "https://sproutboat.com/docs/concepts/handler";

/** The message `check` and `deploy` stop with: what is wrong, how to fix it, where it is documented, and the way past a false positive. */
export function legacyHandlerRefusal(finding: LegacyHandlerFinding, configFile: string): string[] {
  const shown = finding.bindings.slice(0, 4).map((name) => `env.${name}`);
  const names =
    shown.length > 0 ? ` (${shown.join(", ")}${finding.bindings.length > shown.length ? ", ..." : ""})` : "";
  return [
    `${finding.file} reads \`env\` as a global${names}, and ${configFile} runs Workers semantics. Deploying it would fail on every request.`,
    "  What is wrong: a global env with synchronous bindings is the sproutboat.jsonc style. With a wrangler.jsonc the handler is fetch(request, env, ctx), and binding calls (KV, D1, R2, Durable Objects, fetch) return Promises.",
    "  How to fix it: take env as the handler's second argument (fetch(request, env, ctx)), pass it to the code that needs it, and await every binding call.",
    `  Docs: ${HANDLER_DOCS}`,
    `  To keep the old style, deploy with --config sproutboat.jsonc. If this is a false positive (env is yours, not the bindings), run again with ${ALLOW_LEGACY_ENV_FLAG}.`,
  ];
}
