/**
 * Status lines, info blocks and detail for the local commands (build, check, types, dev): the same rules as deploy --host
 * and Cloud deploy. Formatting is a pure function of the event and the style, so tests assert the exact lines.
 */
import { formatStep, type Mark, type OutputStyle, type Verbosity, type Writer } from "./host-output";
import { formatSeconds } from "./cloud-output";
import { painter } from "./style";

export const LABEL_WIDTH = 10;
export const LONG_STEP_MS = 10_000;
export const OUTPUT_FLAGS: readonly string[] = ["--verbose", "-q", "--quiet"];

/** The shared verbosity flags for local commands, removed from `args`; `conflict` when both `-q` and `--verbose` are given. */
export function parseOutputFlags(args: readonly string[]) {
  const loud = args.includes("--verbose");
  const hushed = args.includes("-q") || args.includes("--quiet");
  const verbosity: Verbosity = loud && !hushed ? "verbose" : hushed && !loud ? "quiet" : "normal";
  return {
    verbosity,
    args: args.filter((arg) => !OUTPUT_FLAGS.includes(arg)),
    conflict: loud && hushed,
  };
}

export type CommandEvent =
  | { kind: "step"; mark: Mark; step: string; value?: string }
  | { kind: "info"; label: string; value: string }
  | { kind: "detail"; line: string }
  | { kind: "note"; line: string }
  | { kind: "warn"; message: string };

export type CommandLine = { stream: "out" | "err"; text: string };

export function formatInfo(label: string, value: string, style: { color: boolean }): string {
  const paint = painter(style.color);
  return `${label.padEnd(LABEL_WIDTH)}${paint("2")(value)}`;
}

/** One rendered event and its stream: `✓` lines go to stdout, `!` and `✗` lines to stderr, detail and notes are dim. */
export function formatCommandEvent(event: CommandEvent, style: { color: boolean }): CommandLine {
  const paint = painter(style.color);
  if (event.kind === "step") {
    const failed = event.mark === "fail" || event.mark === "undo" || event.mark === "warn";
    return {
      stream: failed ? "err" : "out",
      text: formatStep({ mark: event.mark, step: event.step, value: event.value }, { ...style, verbosity: "normal" }),
    };
  }
  if (event.kind === "info") return { stream: "out", text: formatInfo(event.label, event.value, style) };
  if (event.kind === "detail" || event.kind === "note") return { stream: "out", text: paint("2")(event.line) };
  const message = event.message.startsWith("! ") ? event.message.slice(2) : event.message;
  return { stream: "err", text: `${paint("33")("!")} ${message}` };
}

export type CommandOutput = {
  /** One status line. `final` ones are what `-q` keeps besides errors. */
  step(mark: Mark, step: string, value?: string, options?: { final?: boolean }): void;
  /** A padded label and a dim value: `--verbose`, or `always` when the default output shows it. Hidden by `-q`. */
  info(label: string, value: string, options?: { always?: boolean }): void;
  /** A dim detail line: `--verbose` only. */
  detail(line: string): void;
  /** A dim secondary line, such as a hint: the default output shows it, `-q` hides it. */
  note(line: string): void;
  /** An amber `!` line on stderr; hidden by `-q`. */
  warn(message: string): void;
};

export function createCommandOutput(style: OutputStyle, write: Writer): CommandOutput {
  const quiet = style.verbosity === "quiet";
  const verbose = style.verbosity === "verbose";
  const emit = (event: CommandEvent) => {
    const line = formatCommandEvent(event, style);
    (line.stream === "err" ? write.err : write.out)(line.text);
  };
  return {
    step: (mark, step, value, options) => {
      if (quiet && mark !== "fail" && !options?.final) return;
      emit({ kind: "step", mark, step, value });
    },
    info: (label, value, options) => {
      if (quiet || (!verbose && !options?.always)) return;
      emit({ kind: "info", label, value });
    },
    detail: (line) => {
      if (verbose) emit({ kind: "detail", line });
    },
    note: (line) => {
      if (!quiet) emit({ kind: "note", line });
    },
    warn: (message) => {
      if (!quiet) emit({ kind: "warn", message });
    },
  };
}

/** The value of `✓ compiled`: `101.6 s · cache miss`. */
export const formatCompiledValue = (compileMs: number, cache: "hit" | "miss" | "bypass"): string =>
  `${formatSeconds(compileMs)} · cache ${cache}`;

/** The long-step line: `… compiling        10 s`. */
export function formatElapsedStep(step: string, elapsedMs: number, style: { color: boolean }): string {
  return formatStep(
    { mark: "wait", step, value: `${Math.floor(elapsedMs / 1000)} s` },
    { verbosity: "normal", ...style },
  );
}

export type LongStepOptions = {
  step: string;
  color: boolean;
  /** Updated in place on a terminal; a new line per interval when piped or with NO_COLOR. */
  inPlace: boolean;
  write: (text: string) => void;
  intervalMs?: number;
  now?: () => number;
};

/** Prints a wait line every interval while a step runs; `stop` clears the in-place line and the timer. */
export type LongStep = { stop(): void };

export function startLongStep(options: LongStepOptions): LongStep {
  const interval = options.intervalMs ?? LONG_STEP_MS;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let shown = false;
  const timer = setInterval(() => {
    const line = formatElapsedStep(options.step, now() - startedAt, { color: options.color });
    if (options.inPlace) {
      options.write(`\r\x1b[2K${line}`);
      shown = true;
    } else {
      options.write(`${line}\n`);
    }
  }, interval);
  return {
    stop: () => {
      clearInterval(timer);
      if (options.inPlace && shown) options.write("\r\x1b[2K");
    },
  };
}
