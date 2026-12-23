/**
 * Local secret input (#275), modelled on Wrangler. `dev` takes secrets from `.dev.vars` or the `.env` files, never both, and
 * from the process environment only with CLOUDFLARE_INCLUDE_PROCESS_ENV=true; `run` is stricter: a missing declared secret
 * fails. Warnings never repeat the text of a line, so a value cannot leak through one.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export type EnvEntry = { key: string; value: string; line: number };
export type EnvSource = "option" | "env file" | "environment";
export type ParsedEnv = { entries: EnvEntry[]; warnings: string[] };

/** A file that could not be read at all (a missing explicit file). The message is safe to print. */
export class EnvFileError extends Error {}

/** Declared secrets that are unset or empty, for a launch that must not start without them. Names only. */
export class MissingSecretsError extends Error {
  constructor(
    readonly names: string[],
    where: string,
  ) {
    super(
      `missing declared secret${names.length === 1 ? "" : "s"}: ${names.join(", ")}. Set ${names.length === 1 ? "it" : "them"} in ${where} or in the environment.`,
    );
  }
}

const ASSIGNMENT = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*|:\s+)(.*)$/;

export function parseDotenv(text: string, label: string): ParsedEnv {
  const source = (text.startsWith("﻿") ? text.slice(1) : text).replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  const byKey = new Map<string, EnvEntry>();
  const warnings: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = ASSIGNMENT.exec(line);
    if (!match) {
      warnings.push(`${label}:${index + 1}: skipped, not a NAME=value assignment`);
      continue;
    }
    const key = match[1];
    const rest = match[2].trimStart();
    const quote = rest[0];
    let value: string;
    if (quote === "'" || quote === '"' || quote === "`") {
      let out = "";
      let row = index;
      let column = 0;
      let current = rest.slice(1);
      let closed = false;
      for (;;) {
        while (column < current.length) {
          const char = current[column];
          // As in dotenv, an escaped closing quote does not end the value (and the backslash stays).
          if (char === "\\" && current[column + 1] === quote) {
            out += char + quote;
            column += 2;
            continue;
          }
          if (char === quote) {
            closed = true;
            break;
          }
          out += char;
          column += 1;
        }
        if (closed || row + 1 >= lines.length) break;
        row += 1;
        current = lines[row];
        column = 0;
        out += "\n";
      }
      if (!closed) {
        warnings.push(`${label}:${index + 1}: skipped, unterminated ${quote} quote`);
        break;
      }
      index = row;
      value = quote === '"' ? out.replace(/\\n/g, "\n").replace(/\\r/g, "\r") : out;
    } else {
      const hash = rest.indexOf("#");
      value = (hash >= 0 ? rest.slice(0, hash) : rest).trim();
    }
    byKey.set(key, { key, value, line: index + 1 });
  }
  return { entries: [...byKey.values()], warnings };
}

export async function readEnvFile(path: string): Promise<ParsedEnv> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT") throw new EnvFileError(`env file not found: ${path}`);
    throw new EnvFileError(`could not read ${path}: ${code ?? "unknown error"}`);
  }
  return parseDotenv(text, path);
}

export function mergeEntries(layers: EnvEntry[][]): EnvEntry[] {
  const merged = new Map<string, EnvEntry>();
  for (const layer of layers) for (const entry of layer) merged.set(entry.key, entry);
  return [...merged.values()];
}

export type EnvInput = {
  inherited: Record<string, string | undefined>;
  file?: EnvEntry[];
  options?: Record<string, string>;
};
export type ResolvedEnvironment = { env: Record<string, string>; sources: Map<string, EnvSource> };

/** The environment to launch with, and which layer each name came from. Values are never logged. */
export function resolveEnvironment(input: EnvInput): ResolvedEnvironment {
  const env: Record<string, string> = {};
  const sources = new Map<string, EnvSource>();
  for (const [key, value] of Object.entries(input.inherited)) {
    if (value === undefined) continue;
    env[key] = value;
    sources.set(key, "environment");
  }
  for (const entry of input.file ?? []) {
    env[entry.key] = entry.value;
    sources.set(entry.key, "env file");
  }
  for (const [key, value] of Object.entries(input.options ?? {})) {
    env[key] = value;
    sources.set(key, "option");
  }
  return { env, sources };
}

export function missingSecrets(declared: readonly string[], env: Record<string, string>): string[] {
  return declared.filter((name) => (env[name] ?? "") === "");
}

export type DevVars = {
  values: Record<string, string>;
  used: string[];
  warnings: string[];
};

export async function resolveDevVars(input: {
  projectDir: string;
  envName?: string;
  envFiles?: string[];
  declared: readonly string[];
  inherited: Record<string, string | undefined>;
  /**
   * The config says `secrets.required` (wrangler.jsonc, as Wrangler's `getVarsForDev` does): only the required names (and a name that overrides a var, `varNames`) are taken
   * from .dev.vars or the .env files, the process environment supplies a required name the files do not, and a missing one is Wrangler's warning. Without it (a config with no
   * `secrets`, and the legacy file) every entry is bound, and the process environment only with CLOUDFLARE_INCLUDE_PROCESS_ENV=true.
   */
  required?: boolean;
  varNames?: readonly string[];
}): Promise<DevVars> {
  const warnings: string[] = [];
  const at = (name: string) => resolve(input.projectDir, name);
  const name = input.envName;
  const explicit = input.envFiles ?? [];
  const devVarsPath = [name ? at(`.dev.vars.${name}`) : undefined, at(".dev.vars")].find(
    (path) => path !== undefined && existsSync(path),
  );
  const loadDotEnv = input.inherited.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV !== "false";
  const dotEnvCandidates =
    explicit.length > 0
      ? explicit
      : [
          at(".env"),
          ...(name ? [at(`.env.${name}`)] : []),
          at(".env.local"),
          ...(name ? [at(`.env.${name}.local`)] : []),
        ];

  let layers: EnvEntry[][] = [];
  const used: string[] = [];
  if (devVarsPath !== undefined) {
    const present = dotEnvCandidates.filter((path) => existsSync(path));
    if (present.length > 0)
      warnings.push(`${devVarsPath} exists, so the .env files are not loaded (ignored: ${present.join(", ")})`);
    const parsed = await readEnvFile(devVarsPath);
    warnings.push(...parsed.warnings);
    layers = [parsed.entries];
    used.push(devVarsPath);
  } else if (!loadDotEnv) {
    if (explicit.length > 0)
      warnings.push("CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false, so the --env-file files are not loaded");
  } else {
    for (const path of dotEnvCandidates) {
      // The default files are optional; a file named with --env-file is not.
      if (explicit.length === 0 && !existsSync(path)) continue;
      const parsed = await readEnvFile(path);
      warnings.push(...parsed.warnings);
      layers.push(parsed.entries);
      used.push(path);
    }
  }

  const values: Record<string, string> = {};
  const wanted = new Set([...input.declared, ...(input.varNames ?? [])]);
  for (const entry of mergeEntries(layers))
    if (!input.required || wanted.has(entry.key)) values[entry.key] = entry.value;
  // The process environment never reaches the app by default, and not when .dev.vars is in use. Wrangler's .env branch takes it with `secrets` in the config or
  // CLOUDFLARE_INCLUDE_PROCESS_ENV=true, and a non-empty process value beats the file's (an empty one only fills a name no file has).
  if (
    devVarsPath === undefined &&
    (input.inherited.CLOUDFLARE_INCLUDE_PROCESS_ENV === "true" || (input.required === true && loadDotEnv))
  ) {
    const names = new Set([
      ...input.declared,
      ...Object.keys(values),
      ...(input.required ? (input.varNames ?? []) : []),
    ]);
    for (const name of names) {
      const fromProcess = input.inherited[name];
      if (fromProcess === undefined) continue;
      if (fromProcess !== "" || values[name] === undefined) values[name] = fromProcess;
    }
  }
  // Wrangler's "missing" for a required name is an absent key; an empty value counts as set (dev's own warning for a declared secret still treats empty as unset).
  const missing = input.declared.filter((declaredName) =>
    input.required ? values[declaredName] === undefined : (values[declaredName] ?? "") === "",
  );
  if (missing.length > 0 && input.required) {
    warnings.push(
      `Missing required secrets: ${missing.join(", ")}. Add them to .dev.vars, .env, or set as environment variables.`,
    );
  } else if (missing.length > 0) {
    warnings.push(
      `declared secret${missing.length === 1 ? "" : "s"} with no value: ${missing.join(", ")}. A handler that reads ${missing.length === 1 ? "it" : "one"} gets undefined. Set ${missing.length === 1 ? "it" : "them"} in .dev.vars or a .env file.`,
    );
  }
  return { values, used, warnings };
}
