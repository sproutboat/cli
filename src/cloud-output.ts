/**
 * What a Cloud deploy prints: a head line, one status line per step, and the detail behind `--verbose`.
 * Formatting is a pure function of the event and the style, so a test sees the exact lines and streams.
 */
import { formatHead, formatStep, type Mark, type OutputStyle, type Writer } from "./host-output";
import { painter } from "./style";

const LABEL_WIDTH = 10;

export const formatKiB = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1024))} KiB`;
export const formatMB = (bytes: number): string => `${Math.round(bytes / 1048576)} MB`;
export const formatSeconds = (ms: number): string => (ms < 100 ? "<0.1 s" : `${(ms / 1000).toFixed(1)} s`);

export type BuildStatsView = {
  cached: boolean;
  stats: { wallMs: number | null; peakMemoryBytes: number | null };
};

/** The value of `✓ built`: `4.1 s · peak memory 742 MB`, or why a cached build finished at once. */
export function formatBuildSummary(view: BuildStatsView): string | undefined {
  if (view.cached) return "cached · identical to an earlier build";
  const parts: string[] = [];
  if (view.stats.wallMs !== null) parts.push(formatSeconds(view.stats.wallMs));
  if (view.stats.peakMemoryBytes !== null) parts.push(`peak memory ${formatMB(view.stats.peakMemoryBytes)}`);
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** The value of `… building`: `queued, position 1`; a build that is already running needs no value. */
export function formatBuildState(
  state: string,
  position: number | null,
  waiting: string | null = null,
): string | undefined {
  if (state === "queued") {
    const queued = position === null ? "queued" : `queued, position ${position}`;
    return waiting ? `${queued}, ${waiting}` : queued;
  }
  if (state === "building") return undefined;
  return state;
}

/** One line of the Cloud build log, gutter and all; `--verbose` prints these dimmed. */
export function formatLogLines(text: string): string[] {
  return text
    .replace(/\n+$/, "")
    .split("\n")
    .map((line) => `  | ${line}`);
}

/** `hello-app → acme`. */
export const formatCloudHead = (app: string, team: string): string => formatHead(app, team, undefined);

export type CloudEvent =
  | { kind: "head"; app: string; team: string }
  | { kind: "step"; mark: Mark; step: string; value?: string }
  | { kind: "info"; label: string; value: string }
  | { kind: "detail"; line: string }
  | { kind: "warn"; message: string };

export type CloudLine = { stream: "out" | "err"; text: string };

/** One rendered event and its stream: `✓` lines go to stdout, `✗` and `!` lines to stderr, `--verbose` detail to stdout. */
export function formatCloudEvent(event: CloudEvent, style: { color: boolean }): CloudLine {
  const paint = painter(style.color);
  if (event.kind === "head") return { stream: "out", text: formatCloudHead(event.app, event.team) };
  if (event.kind === "step") {
    const failed = event.mark === "fail" || event.mark === "undo" || event.mark === "warn";
    return {
      stream: failed ? "err" : "out",
      text: formatStep({ mark: event.mark, step: event.step, value: event.value }, { ...style, verbosity: "normal" }),
    };
  }
  if (event.kind === "info") {
    return { stream: "out", text: `${event.label.padEnd(LABEL_WIDTH)}${paint("2")(event.value)}` };
  }
  if (event.kind === "detail") return { stream: "out", text: paint("2")(event.line) };
  const message = event.message.startsWith("! ") ? event.message.slice(2) : event.message;
  return { stream: "err", text: `${paint("33")("!")} ${message}` };
}

export type CloudOutput = {
  /** The first line, once the app and team are known: `hello-app → acme`. */
  head(app: string, team: string): void;
  /** One status line. `final` ones are what `-q` keeps besides errors. */
  step(mark: Mark, step: string, value?: string, options?: { final?: boolean }): void;
  /** A padded label and a dim value: `--verbose`, or `always` for the dry-run plan. Hidden by `-q`. */
  info(label: string, value: string, options?: { always?: boolean }): void;
  /** A dim detail line: `--verbose` only. */
  detail(line: string): void;
  /** An amber `!` line on stderr; hidden by `-q`. */
  warn(message: string): void;
};

export function createCloudOutput(style: OutputStyle, write: Writer): CloudOutput {
  const quiet = style.verbosity === "quiet";
  const verbose = style.verbosity === "verbose";
  const emit = (event: CloudEvent) => {
    const line = formatCloudEvent(event, style);
    (line.stream === "err" ? write.err : write.out)(line.text);
  };
  return {
    head: (app, team) => {
      if (!quiet) emit({ kind: "head", app, team });
    },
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
    warn: (message) => {
      if (!quiet) emit({ kind: "warn", message });
    },
  };
}
