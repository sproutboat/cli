import { painter } from "./style";

/** One way to answer: the flag or setting, and what it does. */
export type FailureWay = { way: string; what: string };

/** What happened, why in one sentence when that helps, and the one command that fixes it. */
export type Failure = { what: string; why?: string; ways?: FailureWay[]; next?: string };

const WIDTH = 100;

/** `text` wrapped at 100 columns: the first line starts with `prefix` (`width` visible columns), the rest with `indent`. */
export function wrapLine(text: string, indent: string, prefix: string, width: number): string[] {
  const lines: string[] = [];
  let line = prefix;
  let used = width;
  let first = true;
  for (const word of text.split(" ")) {
    if (!first && used + 1 + word.length > WIDTH) {
      lines.push(line);
      line = `${indent}${word}`;
      used = indent.length + word.length;
    } else {
      line += first ? word : ` ${word}`;
      used += (first ? 0 : 1) + word.length;
    }
    first = false;
  }
  lines.push(line);
  return lines;
}

/** The shared three lines for a stored team key the Cloud refused: what, why, and the one command that fixes it. */
export function refusedKey(team: string, host: string): Failure {
  return {
    what: `the key for team ${team} was refused by ${host}`,
    why: "it was revoked or has expired",
    next: `sproutboat login --account ${team}`,
  };
}

/** The same for a key passed in the environment: it names the variable and where to make a new key. */
export function refusedEnvKey(source: string, host: string): Failure {
  return {
    what: `${source} was refused by ${host}`,
    why: "the key was revoked or has expired",
    next: "create a new key under Settings, API keys, and update the variable",
  };
}

/** A key given to `login --token` that the Cloud refused: it says the key was refused, not that this machine is logged out. */
export function refusedGivenKey(host: string): Failure {
  return {
    what: `the key you gave was refused by ${host}`,
    why: "it was revoked or has expired",
    next: "sproutboat login",
  };
}

/** No project config in a directory or its parents. */
export function missingConfig(directory: string): Failure {
  return {
    what: `no wrangler.jsonc found in ${directory}`,
    why: "looked for wrangler.json, wrangler.jsonc, wrangler.toml and sproutboat.jsonc here and in the parent directories",
    next: "sproutboat init",
  };
}

/** A `--config` path that does not exist. */
export function missingConfigFile(path: string): Failure {
  return { what: `no config file at ${path}`, next: "sproutboat init" };
}

/** A multiline error message as a failure: the first line is what happened, the rest the why. */
export function messageFailure(message: string, next?: string): Failure {
  const lines = message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const failure: Failure = { what: (lines[0] ?? "the command failed").replace(/:$/, "") };
  const why = lines.slice(1).join(" ").trim();
  if (why.length > 0) failure.why = why;
  if (next !== undefined) failure.next = next;
  return failure;
}

/** The team ways, shared by the non-interactive failure and the prompt cancel line. */
export const TEAM_WAYS: FailureWay[] = [
  { way: "--account <team>", what: "pass the team on the command" },
  { way: "account in sproutboat.settings.jsonc", what: "set the team in the project file" },
  { way: "SPROUTBOAT_ACCOUNT", what: "set the team in the environment" },
];

export const TEAM_CANCEL_WAYS = "use --account <team>, account in sproutboat.settings.jsonc or SPROUTBOAT_ACCOUNT";

/** More than one stored team on a non-interactive run: the three ways to choose one, as aligned rows. */
export function teamChoiceFailure(slugs: readonly string[]): Failure {
  return { what: `you are logged in to ${slugs.length} teams (${slugs.join(", ")})`, ways: TEAM_WAYS };
}

export const INIT_CANCEL_WAYS = "use --template <name>, --list-templates or --yes";

/** `init` with no template and no terminal to ask on: the flags that answer the template question. */
export function initNeedsTemplate(): Failure {
  return {
    what: "init cannot ask for a template without a terminal",
    ways: [
      { way: "--template <name>", what: "scaffold with that template" },
      { way: "--list-templates", what: "show the templates" },
      { way: "--yes", what: "take the defaults without asking" },
    ],
  };
}

/** `delete` with no terminal to ask, so it needs the confirmation flag. */
export function deleteNeedsConfirmation(app: string, next = "sproutboat delete --force"): Failure {
  return {
    what: `this permanently deletes "${app}", its routes and its data`,
    why: "re-run with --force (or -y) to confirm",
    next,
  };
}

/** `✗ what`, then `  why`, then `  next: command`; each sentence on its own line, under 100 columns. */
export function formatFailure(failure: Failure, style: { color: boolean }): string[] {
  const mark = painter(style.color)("31")("✗");
  const lines = wrapLine(failure.what, "  ", `${mark} `, 2);
  if (failure.why !== undefined) lines.push(...wrapLine(failure.why, "  ", "  ", 2));
  if (failure.ways !== undefined && failure.ways.length > 0) {
    lines.push("  choose one in any of these ways:");
    const width = Math.max(...failure.ways.map((row) => row.way.length));
    for (const row of failure.ways) lines.push(`  ${row.way.padEnd(width)}  ${row.what}`);
  }
  if (failure.next !== undefined) lines.push(`  next: ${failure.next}`);
  return lines;
}

const USAGE_PREFIX = "  usage: sproutboat ";
const USAGE_INDENT = " ".repeat("  usage: ".length);

/** The usage mistake in the same shape: the wrapped `✗ what`, then the dim usage on its own indented lines, under 100 columns. */
export function formatUsageError(what: string, usage: string | readonly string[], style: { color: boolean }): string[] {
  const paint = painter(style.color);
  const lines = wrapLine(what, "  ", `${paint("31")("✗")} `, 2);
  const segments = Array.isArray(usage) ? usage : [usage];
  let first = true;
  for (const segment of segments) {
    const prefix = first ? USAGE_PREFIX : USAGE_INDENT;
    for (const line of wrapLine(segment, USAGE_INDENT, prefix, prefix.length)) lines.push(paint("2")(line));
    first = false;
  }
  return lines;
}
