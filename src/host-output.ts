/**
 * What `deploy --host` and `rollback --host` print: one status line per step, a symbol, the step and a value, like cargo or
 * Kamal. `-v` adds the detail (the build report, the box, the copy), `-q` keeps the errors and the final line. The
 * formatting is plain functions of the event and the style, so a test sees the exact lines with no terminal involved.
 */
import { painter } from "./style";

export type Verbosity = "quiet" | "normal" | "verbose";
/** ok: a step done; fail: a step failed; undo: a step taken back; warn: worth a look, not an error; skip: not run. */
export type Mark = "ok" | "fail" | "undo" | "warn" | "skip";

export type OutputStyle = {
  verbosity: Verbosity;
  /** The symbols ✓ ✗ ↩ on a terminal; plain words (ok, FAIL, undo) when the output is piped or logged. */
  symbols: boolean;
  /** Colour on a terminal that wants it (the CLI's rule: a TTY and no NO_COLOR). */
  color: boolean;
};

export type Step = { mark: Mark; step: string; value?: string; final?: boolean };

/** The step names are padded to this width, so the values line up. */
const STEP_WIDTH = 17;

const SYMBOLS = { ok: "✓", fail: "✗", undo: "↩", warn: "!", skip: "-" } satisfies Record<Mark, string>;
const WORDS = { ok: "ok", fail: "FAIL", undo: "undo", warn: "warn", skip: "skip" } satisfies Record<Mark, string>;
const COLORS = { ok: "92", fail: "31", undo: "33", warn: "33", skip: "2" } satisfies Record<Mark, string>;

/** `hello → user@box (sproutd main)`. */
export function formatHead(name: string, host: string, version: string | undefined, style: OutputStyle): string {
  const arrow = style.symbols ? "→" : "->";
  return `${name} ${arrow} ${host}${version === undefined ? "" : ` (sproutd ${version})`}`;
}

/** One status line: `✓ built            7.6 s`. */
export function formatStep(event: Step, style: OutputStyle): string {
  const paint = painter(style.color);
  const mark = style.symbols ? SYMBOLS[event.mark] : WORDS[event.mark].padEnd(4);
  const coloured = paint(COLORS[event.mark])(mark);
  if (event.value === undefined || event.value === "") return `${coloured} ${event.step}`;
  const padded = event.step.length >= STEP_WIDTH ? `${event.step} ` : event.step.padEnd(STEP_WIDTH);
  return `${coloured} ${padded}${event.mark === "ok" ? paint("2")(event.value) : event.value}`;
}

/** `1 release`, `2 releases`. */
export const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** What the daemon says when it rolls a version back: `3 of the first 3 requests failed, 0 s after the deploy`. */
export function shortReason(reason: string): string {
  const requests = /^(\d+) of the first (\d+) requests failed/.exec(reason);
  if (requests) return `${requests[1]}/${requests[2]} requests failed`;
  return reason.replace(/, \d+(\.\d+)? s after the deploy$/, "");
}

export type HostIo = {
  /** The first line, once the box has answered. */
  head(name: string, host: string, version: string | undefined): void;
  /** One status line. The `final` one is the last a successful run prints, and the one `-q` keeps besides errors. */
  step(mark: Mark, step: string, value?: string, options?: { final?: boolean }): void;
  /** A line of detail: shown with `-v` only. */
  detail(line: string): void;
  /** A line that explains the failure above it: always shown. */
  why(line: string): void;
  /** The answer of `--list`: always shown, no status marks. */
  list(line: string): void;
};

export type Writer = { out(line: string): void; err(line: string): void };

export function createHostIo(style: OutputStyle, write: Writer): HostIo {
  const paint = painter(style.color);
  const quiet = style.verbosity === "quiet";
  return {
    head: (name, host, version) => {
      if (!quiet) write.out(formatHead(name, host, version, style));
    },
    step: (mark, step, value, options) => {
      const line = formatStep({ mark, step, value }, style);
      const failed = mark === "fail" || mark === "undo" || mark === "warn";
      if (quiet && mark !== "fail" && !options?.final) return;
      (failed ? write.err : write.out)(line);
    },
    detail: (line) => {
      if (style.verbosity === "verbose") write.out(paint("2")(line));
    },
    why: (line) => write.err(`  ${line}`),
    list: (line) => write.out(line),
  };
}
