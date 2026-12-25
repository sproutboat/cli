/**
 * The command line of `deploy --host` and `rollback --host`, checked before anything runs: which flags go with it, which
 * clash with it, and what each clash means. `--host` is on these two commands only; `dev` has none (Wrangler's
 * `dev --host` means a host to forward requests to).
 */
import { HostError } from "./host-box";
import type { Verbosity } from "./host-output";
import { checkHost, SshError } from "./host-ssh";

export type HostArgs = {
  command: "deploy" | "rollback";
  host: string;
  directory?: string;
  force: boolean;
  kit?: string;
  build?: "box" | "local";
  probePath: string;
  to?: string;
  list: boolean;
  noWait: boolean;
  dryRun: boolean;
  verbosity: Verbosity;
};

export type GlobalsForHost = {
  apiUrl?: string;
  profile?: string;
  env?: string;
};

const VALUES = new Set(["--host", "--kit", "--build", "--probe-path", "--to", "--account"]);
/** No short flag for verbose: `-v` is `--version` everywhere, as in npm, bun and wrangler. */
const OUTPUT_FLAGS = ["--verbose", "-q", "--quiet"];
const FLAGS = new Set(["--force", "--list", "--no-wait", "--dry-run", ...OUTPUT_FLAGS]);

/** Flags `deploy` has for the Cloud or for operators, and what to say when one is given with --host. */
const NOT_WITH_HOST = new Map([
  ["--module", "it uploads a prebuilt module to a control plane"],
  ["--sproutd", "--host compiles with a kit: use --kit <dir | version>"],
  ["--generation", "--host compiles with a kit: use --kit <dir | version>"],
  ["--prepare-out", "it writes a Cloud build input and uploads nothing"],
  ["--allow-legacy-env", "it belongs to the Cloud build; --host builds with the sproutd kit"],
  [
    "--secrets-file",
    "secrets for a server live in <apps>/<name>/secrets.env on the box, outside the releases, and a deploy never copies them",
  ],
]);

export function hasHostFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--host" || arg.startsWith("--host="));
}

const ONLY_WITH_HOST = new Map([
  ["deploy", ["--kit", "--build", "--probe-path", "--force"]],
  ["rollback", ["--to", "--list", "--force", "--probe-path", "--no-wait", ...OUTPUT_FLAGS]],
]);

/** Flags that mean nothing without --host: said instead of being ignored. */
export function hostOnlyFlag(command: string, args: readonly string[]): string | undefined {
  return ONLY_WITH_HOST.get(command)?.find((flag) => args.some((arg) => arg === flag || arg.startsWith(`${flag}=`)));
}

export function parseHostArgs(
  command: "deploy" | "rollback",
  args: readonly string[],
  globals: GlobalsForHost,
): HostArgs | { error: string } {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positional: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (VALUES.has(name)) {
      const value = eq < 0 ? args[(at += 1)] : arg.slice(eq + 1);
      if (value === undefined || value === "" || (eq < 0 && value.startsWith("--")))
        return { error: `${name} needs a value` };
      values.set(name, value);
    } else if (FLAGS.has(name)) flags.add(name);
    else if (NOT_WITH_HOST.has(name))
      return {
        error: `${name} cannot be used with --host: ${NOT_WITH_HOST.get(name)}`,
      };
    else if (arg.startsWith("-")) return { error: `unknown option ${arg}` };
    else positional.push(arg);
  }
  if (positional.length > 1)
    return {
      error: `${command} --host takes one project directory, not ${positional.length} arguments`,
    };
  const clash = [
    globals.apiUrl !== undefined ? "--api-url" : undefined,
    globals.profile !== undefined ? "--profile" : undefined,
    values.has("--account") ? "--account" : undefined,
    globals.env !== undefined ? "--env" : undefined,
  ].filter((flag): flag is string => flag !== undefined);
  if (clash.length > 0)
    return {
      error: `--host deploys straight to your own server, so it cannot be combined with ${clash.join(", ")}: a control plane, a profile, a team or an environment has no meaning there`,
    };
  const loud = flags.has("--verbose");
  const hushed = flags.has("-q") || flags.has("--quiet");
  if (loud && hushed)
    return {
      error: "--verbose and -q cannot be used together: one adds detail, the other removes it",
    };
  const host = values.get("--host")!;
  try {
    checkHost(host);
  } catch (error) {
    if (error instanceof SshError) return { error: error.message };
    throw error;
  }
  if (command === "deploy" && (values.has("--to") || flags.has("--list")))
    return { error: "--to and --list belong to rollback" };
  if (command === "rollback" && (values.has("--kit") || values.has("--build") || flags.has("--dry-run")))
    return {
      error: "--kit, --build and --dry-run belong to deploy: a rollback relinks a release that is built already",
    };
  const build = values.get("--build");
  if (build !== undefined && build !== "box" && build !== "local")
    return { error: `--build takes box or local, not "${build}"` };
  if (build === "box" && values.has("--kit"))
    return {
      error: "--build box compiles with the kit the box has, so it cannot be combined with --kit",
    };
  return {
    command,
    host,
    directory: positional[0],
    force: flags.has("--force"),
    kit: values.get("--kit"),
    build,
    probePath: values.get("--probe-path") ?? "/",
    to: values.get("--to"),
    list: flags.has("--list"),
    noWait: flags.has("--no-wait"),
    dryRun: flags.has("--dry-run"),
    verbosity: loud ? "verbose" : hushed ? "quiet" : "normal",
  };
}

/** The app's static assets must be a folder inside the project: the release carries it at the same relative path. */
export function assetsPathForHost(directory: string | undefined): string | undefined {
  if (directory === undefined) return undefined;
  const clean = directory.replace(/^\.\//, "").replace(/\/+$/, "");
  if (clean === "" || clean === "." || clean.startsWith("/") || clean.split("/").includes(".."))
    throw new HostError(
      `assets.directory "${directory}" is outside the project folder: for --host it must be a folder inside the project, because the release carries it at the same relative path`,
    );
  if (clean.split("/")[0] === ".sproutboat")
    throw new HostError(
      `assets.directory "${directory}" is in .sproutboat/: for --host that folder of a release holds the bundle it was compiled from; put the assets elsewhere`,
    );
  return clean;
}
