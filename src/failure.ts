import { painter } from "./style";

/** What happened, why in one sentence when that helps, and the one command that fixes it. */
export type Failure = { what: string; why?: string; next?: string };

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

/** `✗ what`, then `  why`, then `  next: command`; each sentence on its own line, under 100 columns. */
export function formatFailure(failure: Failure, style: { color: boolean }): string[] {
  const mark = painter(style.color)("31")("✗");
  const lines = wrapLine(failure.what, "  ", `${mark} `, 2);
  if (failure.why !== undefined) lines.push(...wrapLine(failure.why, "  ", "  ", 2));
  if (failure.next !== undefined) lines.push(`  next: ${failure.next}`);
  return lines;
}
