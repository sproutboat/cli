/**
 * Build-time reading of `import(expr)`. A computed specifier is the one import a bundler cannot resolve, and the CLI used
 * to refuse it; now the runtime resolves it against the built-ins and rejects the rest as workerd does (081). This pass
 * names each site the build cannot resolve, and turns a specifier with a known set into literal imports.
 */
import { readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { dynamicImports, maskNonCode } from "@sproutboat/runtime";

/** How a computed site was read. `builtin` is resolved by the runtime's own two-name table. */
export type DynamicImportKind = "builtin" | "literal" | "constant" | "unknown";

export type DynamicImportReport = {
  /** The bundled module the call is in, when Bun's `// path` comment names it. */
  module?: string;
  /** The argument as written, shortened for a message. */
  expression: string;
  kind: DynamicImportKind;
  /** The specifier a literal or single-assignment constant names. */
  specifier?: string;
};

const BUILTINS = new Set(["cloudflare:workers", "cloudflare:sockets"]);
const MAX_EXPRESSION = 60;

const shorten = (text: string): string =>
  text.length <= MAX_EXPRESSION ? text : `${text.slice(0, MAX_EXPRESSION - 1)}…`;

/** Index just past the `)` that closes the call whose argument starts at `from`, in the masked source. */
function closeParen(masked: string, from: number): number {
  let depth = 0;
  for (let i = from; i < masked.length; i++) {
    const c = masked[i];
    if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/** A string bound once in the bundle: `var cfWorkers = "cloudflare:workers"`. */
type Constant = { value: string; declarations: number; assignments: number };

function stringConstants(masked: string, source: string): Map<string, Constant> {
  const found = new Map<string, Constant>();
  const re = /(?:^|[;{}\n])\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(["'`])/g;
  for (let m = re.exec(masked); m !== null; m = re.exec(masked)) {
    const name = m[1]!;
    const at = re.lastIndex - 1;
    const quote = m[2]!;
    const prior = found.get(name);
    if (prior !== undefined) {
      prior.declarations++;
      continue;
    }
    const close = masked.indexOf(quote, at + 1);
    if (close < 0) continue;
    if (quote === "`" && source.slice(at, close).includes("${")) continue;
    found.set(name, { value: source.slice(at + 1, close), declarations: 1, assignments: 0 });
  }
  for (const [name, constant] of found) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const assign = new RegExp(`(?:^|[^\\w$.])${escaped}\\s*=(?!=)`, "g");
    constant.assignments = (masked.match(assign) ?? []).length;
  }
  return found;
}

/** The `// src/x.ts` comment Bun writes before a module's code, when one precedes `at`. */
function moduleAt(source: string, at: number): string | undefined {
  const from = source.lastIndexOf("// ", at);
  if (from < 0 || (from > 0 && source[from - 1] !== "\n")) return undefined;
  const lineEnd = source.indexOf("\n", from);
  const name = source.slice(from + 3, lineEnd < 0 ? undefined : lineEnd).trim();
  if (name === "" || name.includes(" ")) return undefined;
  return name;
}

/**
 * Read every `import(expr)` in a bundle. Never changes the source: an unresolved call is still the runtime's to reject,
 * which is what workerd does. Reports only sites this build cannot resolve.
 */
export function analyzeDynamicImports(source: string): DynamicImportReport[] {
  if (!/\bimport\s*\(/.test(source)) return [];
  const masked = maskNonCode(source);
  const constants = stringConstants(masked, source);
  const reports: DynamicImportReport[] = [];
  for (const site of dynamicImports(source, masked)) {
    const module = moduleAt(source, site.start);
    if (site.specifier !== null) {
      const kind: DynamicImportKind = BUILTINS.has(site.specifier) ? "builtin" : "literal";
      reports.push({ module, expression: JSON.stringify(site.specifier), kind, specifier: site.specifier });
      continue;
    }
    const close = closeParen(masked, site.end);
    if (close < 0) continue;
    const expression = source.slice(site.end, close).trim();
    const identifier = /^([A-Za-z_$][\w$]*)$/.exec(expression)?.[1];
    const constant = identifier === undefined ? undefined : constants.get(identifier);
    if (constant !== undefined && constant.declarations === 1 && constant.assignments === 1) {
      reports.push({
        module,
        expression: shorten(expression),
        kind: BUILTINS.has(constant.value) ? "builtin" : "constant",
        specifier: constant.value,
      });
      continue;
    }
    reports.push({ module, expression: shorten(expression), kind: "unknown" });
  }
  return reports;
}

const unresolved = (report: DynamicImportReport): boolean => report.kind === "unknown" || report.kind === "constant";

/** One line per site the build cannot resolve, for a warning or a refusal. */
export function describeDynamicImports(reports: DynamicImportReport[]): string[] {
  return reports.filter(unresolved).map((report) => {
    const where = report.module === undefined ? "" : `${report.module}: `;
    const named = report.kind === "constant" ? `, which is ${JSON.stringify(report.specifier)}` : "";
    return `${where}import(${report.expression})${named} is computed at run time`;
  });
}

/** The strict policy: a computed specifier with no known set fails the build instead of rejecting at run time. */
export function dynamicImportRefusal(reports: DynamicImportReport[]): string[] | null {
  const lines = describeDynamicImports(reports);
  if (lines.length === 0) return null;
  return [
    "dynamic import() with a specifier this build cannot resolve:",
    ...lines.map((line) => `  ${line}`),
    "Use a literal specifier, or SPROUTBOAT_DYNAMIC_IMPORTS=runtime to reject it at run time as workerd does.",
  ];
}

const SET_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".json"]);

/**
 * Candidates for `import("./dir/" + name)`: one level of `./dir/`, relative to the importing module. `undefined` when the
 * prefix is not a directory inside the project.
 */
export function setCandidates(modulePath: string, prefix: string, projectDir: string): string[] | undefined {
  if (!prefix.startsWith("./") && !prefix.startsWith("../")) return undefined;
  let root: string;
  let dir: string;
  try {
    root = realpathSync(resolve(projectDir));
    dir = realpathSync(resolve(dirname(modulePath), prefix));
  } catch {
    return undefined;
  }
  if (dir !== root && !dir.startsWith(root + sep)) return undefined;
  try {
    if (!statSync(dir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && SET_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf("."))))
    .map((entry) => entry.name)
    .sort();
  return names.length === 0 ? undefined : names.map((name) => `${prefix}${name}`);
}

/** `("./dir/" + name)` or `("literal" + expr)`: the literal prefix that names the candidate set, when there is one. */
function setPrefix(expression: string): string | undefined {
  const m = /^\(?\s*(["'])([^"'\\]*)\1\s*\+/.exec(expression);
  return m?.[2]?.endsWith("/") === true ? m[2] : undefined;
}

export type ExpandedDynamicImports = { code: string; expanded: number };

/**
 * Rewrite `import(expr)` into a switch over literal imports when `expr` is a literal directory plus a suffix, so Bun
 * inlines every candidate. Other sites are left alone; the last branch is the original call, rejected at run time.
 */
export function expandDynamicImportSets(
  source: string,
  options: { modulePath: string; projectDir: string },
): ExpandedDynamicImports {
  if (!/\bimport\s*\(/.test(source)) return { code: source, expanded: 0 };
  const masked = maskNonCode(source);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const site of dynamicImports(source, masked)) {
    if (site.specifier !== null) continue;
    const close = closeParen(masked, site.end);
    if (close < 0) continue;
    const expression = source.slice(site.end, close).trim();
    const prefix = setPrefix(expression);
    if (prefix === undefined) continue;
    const candidates = setCandidates(options.modulePath, prefix, options.projectDir);
    if (candidates === undefined) continue;
    const cases = candidates
      .map((specifier) => `case ${JSON.stringify(specifier)}: return import(${JSON.stringify(specifier)});`)
      .join(" ");
    const rewritten =
      `((__sbImportPath) => { switch (__sbImportPath) { ${cases} ` +
      `default: return import(__sbImportPath); } })(${expression})`;
    edits.push({ start: site.start, end: close + 1, text: rewritten });
  }
  let code = source;
  for (const edit of edits.reverse()) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
  return { code, expanded: edits.length };
}

/** For a warning: the file a bundled module came from, relative to the project. */
export function relativeModule(modulePath: string, projectDir: string): string {
  return relative(projectDir, modulePath) || modulePath;
}
