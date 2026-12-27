import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseDotenv, type ParsedEnv } from "./env-file";

type Environment = Record<string, string | undefined>;

/** The CLI cannot tell which environment is meant. The message names the file and the line, never a value. */
export class ProjectEnvError extends Error {}

/** The folder the CLI was started in: up to 0.81.0 its .env files were read from there, before --cwd took effect. */
const startFolder = currentFolder();

function currentFolder(): string {
  try {
    return process.cwd();
  } catch {
    return "/nonexistent"; // the folder is gone: there are no files, and `--version` still works
  }
}

/** The .env files and their order, as the CLI's runtime loaded them up to 0.81.0; the first one that sets a name wins. */
function dotenvFiles(env: Environment): string[] {
  const given = env.BUN_ENV ?? env.NODE_ENV;
  const mode = given === "production" || given === "test" ? given : "development";
  return [`.env.${mode}.local`, ...(mode === "test" ? [] : [".env.local"]), `.env.${mode}`, ".env"];
}

function readFiles(folder: string, env: Environment) {
  const found: { file: string; text: string; parsed: ParsedEnv }[] = [];
  for (const file of dotenvFiles(env)) {
    const path = resolve(folder, file);
    try {
      // A folder is a common Python environment; a named pipe would wait for a writer.
      if (!statSync(path).isFile()) continue;
      const text = readFileSync(path, "utf8");
      found.push({ file, text, parsed: parseDotenv(text, file) });
    } catch {
      continue; // absent or unreadable
    }
  }
  return found;
}

/** The line of a quote that never closes, when CLOUDFLARE_ENV is set on it or after it: the parser stops there. */
function hiddenBehindQuote(text: string, parsed: ParsedEnv): number | undefined {
  const at = parsed.warnings.map((warning) => /:(\d+): skipped, unterminated/.exec(warning)?.[1]).find(Boolean);
  if (at === undefined) return undefined;
  const rest = text.split(/\r\n?|\n/).slice(Number(at) - 1);
  return rest.some((line) => /^\s*(?:export\s+)?CLOUDFLARE_ENV\s*[=:]/.test(line)) ? Number(at) : undefined;
}

/**
 * CLOUDFLARE_ENV from the shell, else from the .env files. It is the one setting of the CLI those files may carry: it only
 * picks an environment that the config defines, and losing it would target another app.
 */
export function cloudflareEnv(folder: string = startFolder, env: Environment = process.env): string | undefined {
  if (env.CLOUDFLARE_ENV !== undefined) return env.CLOUDFLARE_ENV || undefined;
  for (const { file, text, parsed } of readFiles(folder, env)) {
    const line = hiddenBehindQuote(text, parsed);
    if (line !== undefined)
      throw new ProjectEnvError(
        `${file}:${line}: a quote is not closed, so CLOUDFLARE_ENV cannot be read; close it, or pass --env <name>`,
      );
    const entry = parsed.entries.find((e) => e.key === "CLOUDFLARE_ENV");
    if (entry) return entry.value || undefined;
  }
  return undefined;
}

/** The settings among `names` that a .env file sets and the shell does not: the CLI took them from there up to 0.81.0. */
export function ignoredSettings(
  names: readonly string[],
  folder: string = startFolder,
  env: Environment = process.env,
): string[] {
  const set = new Set(readFiles(folder, env).flatMap(({ parsed }) => parsed.entries.map((entry) => entry.key)));
  return names.filter((name) => set.has(name) && env[name] === undefined);
}
