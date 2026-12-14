/**
 * Flags every command accepts, parsed in one place and removed from argv before a command sees it, with Wrangler's semantics
 * (-c/--config, --cwd, -e/--env, --env-file, --profile, --api-url, -v). A repeated single-value flag takes its last value;
 * after a bare `--` nothing is read; `-h/--help` stays for the command; `-v` is `--verbose` on `deploy --host` and `rollback --host`.
 */
import { dirname, join, resolve } from "node:path";
import { findProjectFile, LEGACY_FILE } from "./project-config";

export type GlobalFlags = {
  config?: string;
  cwd?: string;
  env?: string;
  envFiles: string[];
  profile?: string;
  /** `--api-url`: taken out here so every command that talks to a control plane honours it, in both forms. */
  apiUrl?: string;
  version: boolean;
};

export type GlobalParse = { flags: GlobalFlags; rest: string[] } | { error: string };

type Spec = { names: readonly string[]; key: "config" | "cwd" | "env" | "envFiles" | "profile" | "apiUrl" };

const VALUE_FLAGS: readonly Spec[] = [
  { names: ["-c", "--config"], key: "config" },
  { names: ["--cwd"], key: "cwd" },
  { names: ["-e", "--env"], key: "env" },
  { names: ["--env-file"], key: "envFiles" },
  { names: ["--profile"], key: "profile" },
  { names: ["--api-url"], key: "apiUrl" },
];

/** Per-command flags whose value is free text: it must never be read as a global flag (`--value -e`). */
const FREE_TEXT_FLAGS = new Set(["--value", "--token", "--search", "--outcome", "--name", "--command"]);

/** The command word of an argument list: the first argument that is neither a flag nor the value of a global flag. */
function commandOf(argv: readonly string[]): string | undefined {
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at]!;
    if (arg === "--") return undefined;
    if (!arg.startsWith("-")) return arg;
    if (!arg.includes("=") && VALUE_FLAGS.some((spec) => spec.names.includes(arg))) at += 1;
  }
  return undefined;
}

/** `deploy --host` and `rollback --host` take `-v` as `--verbose`. */
function verboseV(argv: readonly string[]): boolean {
  const command = commandOf(argv);
  return (
    (command === "deploy" || command === "rollback") &&
    argv.some((arg) => arg === "--host" || arg.startsWith("--host="))
  );
}

export function extractGlobalFlags(argv: readonly string[]): GlobalParse {
  const flags: GlobalFlags = { envFiles: [], version: false };
  const dashV = verboseV(argv) ? undefined : "-v";
  const rest: string[] = [];
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at];
    if (arg === "--") {
      rest.push(...argv.slice(at));
      break;
    }
    if (FREE_TEXT_FLAGS.has(arg)) {
      rest.push(arg);
      if (at + 1 < argv.length) rest.push(argv[(at += 1)]);
      continue;
    }
    if (arg === dashV || arg === "--version") {
      flags.version = true;
      continue;
    }
    const eq = arg.startsWith("-") ? arg.indexOf("=") : -1;
    const name = eq < 0 ? arg : arg.slice(0, eq);
    const spec = VALUE_FLAGS.find((candidate) => candidate.names.includes(name));
    if (!spec) {
      rest.push(arg);
      continue;
    }
    const value = eq < 0 ? argv[(at += 1)] : arg.slice(eq + 1);
    if (value === undefined || value === "" || (eq < 0 && value.startsWith("-") && value !== "-"))
      return { error: `${name} needs a value` };
    if (spec.key === "envFiles") flags.envFiles.push(value);
    else flags[spec.key] = value;
  }
  return { flags, rest };
}

let current: GlobalFlags = { envFiles: [], version: false };

export function setGlobalFlags(flags: GlobalFlags): void {
  current = flags;
}

export function globalFlags(): GlobalFlags {
  return current;
}

export type ProjectLocation = {
  directory: string;
  configPath: string;
  /** Other project files in the same directory that lose to `configPath`, in Wrangler order. */
  shadowed: string[];
};

export function locateProject(
  positional: string | undefined,
  config: string | undefined = current.config,
  cwd: string = process.cwd(),
): ProjectLocation {
  if (config === undefined) {
    const start = resolve(cwd, positional ?? ".");
    // Wrangler's lookup: the first of wrangler.json, wrangler.jsonc, wrangler.toml, then the legacy sproutboat.jsonc, in this
    // directory or the nearest parent that has one.
    const found = findProjectFile(start);
    if (found) return { directory: found.directory, configPath: found.configPath, shadowed: found.shadowed };
    return { directory: start, configPath: join(start, LEGACY_FILE), shadowed: [] };
  }
  const configPath = resolve(cwd, config);
  const directory = dirname(configPath);
  if (positional !== undefined && resolve(cwd, positional) !== directory)
    throw new Error(
      `--config ${config} is in ${directory}, but the project directory says ${resolve(cwd, positional)}; pass one`,
    );
  return { directory, configPath, shadowed: [] };
}
