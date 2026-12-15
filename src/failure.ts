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

/** `✗ what`, then `  why`, then `  next: command`; each sentence on its own line, under 100 columns. */
export function formatFailure(failure: Failure, style: { color: boolean }): string[] {
  const mark = painter(style.color)("31")("✗");
  const lines = wrapLine(failure.what, "  ", `${mark} `, 2);
  if (failure.why !== undefined) lines.push(...wrapLine(failure.why, "  ", "  ", 2));
  if (failure.next !== undefined) lines.push(`  next: ${failure.next}`);
  return lines;
}
