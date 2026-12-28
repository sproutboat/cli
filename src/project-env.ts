import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

type Environment = Record<string, string | undefined>;

/** The settings of the CLI that a project's .env files may carry, as Wrangler reads its own from there. The shell wins. */
const PROJECT_SETTINGS = [
  "CLOUDFLARE_ENV",
  "SPROUTBOAT_API_TOKEN",
  "SPROUTBOAT_TOKEN",
  "SPROUTBOAT_ACCOUNT",
  "SPROUTBOAT_PROFILE",
  "SPROUTBOAT_LIMITS_MEMORY_MB",
  "SPROUTBOAT_LIMITS_WALL_MS",
  "SPROUTBOAT_LIMITS_STORAGE_MB",
] as const;

/** These decide where a token goes or which login is used, so a file never sets them. */
const ADDRESS_SETTINGS = ["SPROUTBOAT_API_URL", "SPROUTBOAT_CONFIG_DIR"] as const;

type Variable = { value: string; shell: boolean };

export type ProjectEnv = {
  /** The shell's environment and everything in the .env files: for the project's own app, never for the CLI. */
  app: Environment;
  /** The shell's environment and PROJECT_SETTINGS from the .env files: what the CLI itself reads. */
  cli: Environment;
  /** The file that gave a name its value; undefined when the shell set it or nothing did. */
  fileOf: (name: string) => string | undefined;
  /** True when the value is the shell's, also when a file only names it (`TOKEN=$SHELL_TOKEN`). */
  fromShell: (name: string) => boolean;
  /** Where a file sets an address the shell leaves unset or empty. */
  addressInFile: { name: (typeof ADDRESS_SETTINGS)[number]; file: string }[];
};

/** The folder the CLI was started in: up to 0.81.0 its .env files were read from there, before --cwd took effect. */
const startFolder = currentFolder();

function currentFolder(): string {
  try {
    return process.cwd();
  } catch {
    return "/nonexistent"; // the folder is gone: there are no files, and `--version` still works
  }
}

/** The .env files in the order Bun loads them; the first one that sets a name wins. */
function dotenvFiles(env: Environment): string[] {
  const given = env.BUN_ENV ?? env.NODE_ENV;
  const mode = given === "production" || given === "test" ? given : "development";
  return [`.env.${mode}.local`, ...(mode === "test" ? [] : [".env.local"]), `.env.${mode}`, ".env"];
}

function readRegularFile(path: string): string | undefined {
  try {
    // A folder is a common Python environment; a named pipe would wait for a writer.
    return statSync(path).isFile() ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined; // absent or unreadable
  }
}

const BLANK = "[\\t\\v\\f \\n\\r]";
const NAME = `([\\w.-]+)${BLANK}*(?:=|:${BLANK})`;
const ASSIGNMENT = new RegExp(`export${BLANK}+${NAME}|${NAME}`, "y");
const BLANKS = new RegExp(`${BLANK}*`, "y");
const QUOTED = /"((?:\\[^]|[^"\\])*)"|'((?:\\[^]|[^'\\])*)'|`((?:\\[^]|[^`\\])*)`/y;
const UNQUOTED = /[^#\r\n]*/y;
const REST_OF_LINE = /[^\r\n]*[\r\n]?/y;

/** Bun's own parser (src/dotenv/env_loader.rs), so a file means what it meant when Bun loaded it. */
export function parseBunDotenv(source: string): Map<string, string> {
  const text = source.startsWith("﻿") ? source.slice(1) : source;
  const values = new Map<string, string>();
  let at = 0;
  const take = (pattern: RegExp): RegExpExecArray | undefined => {
    pattern.lastIndex = at;
    const match = pattern.exec(text) ?? undefined;
    if (match !== undefined) at = pattern.lastIndex;
    return match;
  };
  while (at < text.length) {
    take(BLANKS);
    const assignment = take(ASSIGNMENT);
    if (assignment === undefined) {
      take(REST_OF_LINE);
      continue;
    }
    const start = at;
    take(BLANKS);
    const quoted = take(QUOTED);
    let value: string;
    if (quoted !== undefined) {
      take(REST_OF_LINE);
      value =
        quoted[1] !== undefined
          ? quoted[1].replace(/\\([^])|\r\n?/g, (all, escaped?: string) =>
              escaped === undefined ? "\n" : escaped === "n" ? "\n" : escaped === "r" ? "\r" : all,
            )
          : (quoted[2] ?? quoted[3] ?? "").replace(/\r\n?/g, "\n");
    } else {
      at = start;
      value = (take(UNQUOTED)?.[0] ?? "").replace(/^[\t\v\f ]+|[\t\v\f ]+$/g, "");
    }
    values.set(assignment[1] ?? assignment[2] ?? "", value);
  }
  return values;
}

/** The end of the `${` whose content starts at `from`, or -1. */
function closingBrace(value: string, from: number): number {
  let nested = 1;
  for (let at = from; at < value.length; at += 1) {
    if (value[at] === "\\") at += 1;
    else if (value.startsWith("${", at)) {
      nested += 1;
      at += 1;
    } else if (value[at] === "}" && --nested === 0) return at;
  }
  return -1;
}

/** `$NAME`, `${NAME}` and `${NAME:-default}`, left to right, as Bun fills them in; any other form stays as it is. */
function expand(value: string, read: (name: string) => string | undefined, depth = 0): string {
  let out = "";
  let at = 0;
  while (at < value.length) {
    if (value.startsWith("\\$", at)) {
      out += "$";
      at += 2;
    } else if (value.startsWith("${", at)) {
      const close = closingBrace(value, at + 2);
      if (close < 0) return out + value.slice(at);
      const [, name = "", rest = ""] = /^(\w*)([^]*)$/.exec(value.slice(at + 2, close)) ?? [];
      if (rest === "") out += read(name) ?? "";
      else if (rest.startsWith(":-"))
        out += read(name) ?? (depth < 200 ? expand(rest.slice(2), read, depth + 1) : rest.slice(2));
      else out += value.slice(at, close + 1);
      at = close + 1;
    } else {
      const name = value[at] === "$" ? /^\w+/.exec(value.slice(at + 1))?.[0] : undefined;
      out += name === undefined ? value[at] : (read(name) ?? "");
      at += 1 + (name?.length ?? 0);
    }
  }
  return out;
}

export function projectEnv(folder: string = startFolder, env: Environment = process.env): ProjectEnv {
  const variables = new Map<string, Variable>();
  for (const [name, value] of Object.entries(env)) if (value !== undefined) variables.set(name, { value, shell: true });
  const files = new Map<string, string>();
  const addressInFile: ProjectEnv["addressInFile"] = [];
  const addressesSeen = new Set<string>();
  for (const file of dotenvFiles(env)) {
    const text = readRegularFile(resolve(folder, file));
    if (text === undefined) continue;
    const parsed = parseBunDotenv(text);
    for (const name of ADDRESS_SETTINGS) {
      const value = parsed.get(name);
      if (value === undefined || addressesSeen.has(name)) continue;
      addressesSeen.add(name);
      if (value !== "" && !env[name]) addressInFile.push({ name, file });
    }
    const added = [...parsed].filter(([name]) => !variables.has(name));
    for (const [name, value] of added) {
      variables.set(name, { value, shell: false });
      files.set(name, file);
    }
    for (const [name, value] of added) {
      let shell = false;
      const read = (other: string) => {
        const variable = variables.get(other);
        shell ||= variable?.shell === true;
        return variable?.value;
      };
      variables.set(name, { value: expand(value, read), shell });
    }
  }
  const app: Environment = {};
  for (const [name, variable] of variables) app[name] = variable.value;
  const cli = { ...env };
  for (const name of PROJECT_SETTINGS) cli[name] = app[name];
  return {
    app,
    cli,
    fileOf: (name) => files.get(name),
    fromShell: (name) => variables.get(name)?.shell === true,
    addressInFile,
  };
}

/** The settings among `names` that a .env file sets, the shell does not, and the CLI does not take from there. */
export function ignoredSettings(names: readonly string[], project: ProjectEnv): string[] {
  const known = new Set<string>([...PROJECT_SETTINGS, ...ADDRESS_SETTINGS]);
  return names.filter((name) => !known.has(name) && project.fileOf(name) !== undefined && project.app[name] !== "");
}
