import { formatFailure, type Failure } from "./failure";
import { colorWanted, painter } from "./style";

/** Keys the prompt reader understands; the reducers below are pure functions of (state, key). */
export type PromptKey =
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "enter" }
  | { kind: "backspace" }
  | { kind: "cancel" }
  | { kind: "char"; char: string };

const ESCAPES: { sequence: string; key: PromptKey }[] = [
  { sequence: "\x1b[A", key: { kind: "up" } },
  { sequence: "\x1b[B", key: { kind: "down" } },
  { sequence: "\x1bOA", key: { kind: "up" } },
  { sequence: "\x1bOB", key: { kind: "down" } },
];

export type ParsedPromptKeys = { keys: PromptKey[]; rest: string };

/** Raw stdin bytes to keys; a trailing partial escape sequence stays in `rest` for the next chunk. */
export function parsePromptKeys(input: string): ParsedPromptKeys {
  const keys: PromptKey[] = [];
  let at = 0;
  while (at < input.length) {
    const rest = input.slice(at);
    const char = String.fromCodePoint(input.codePointAt(at)!);
    if (char === "\x1b") {
      const escape = ESCAPES.find((entry) => rest.startsWith(entry.sequence));
      if (escape) {
        keys.push(escape.key);
        at += escape.sequence.length;
        continue;
      }
      if (ESCAPES.some((entry) => entry.sequence.startsWith(rest))) return { keys, rest };
      if (rest[1] === "[" || rest[1] === "O") {
        let end = at + 2;
        while (end < input.length && (input.charCodeAt(end) < 0x40 || input.charCodeAt(end) > 0x7e)) end += 1;
        if (end >= input.length) return { keys, rest };
        at = end + 1;
        continue;
      }
      at += 1;
      continue;
    }
    if (char === "\x03" || char === "\x04") keys.push({ kind: "cancel" });
    else if (char === "\r" || char === "\n") keys.push({ kind: "enter" });
    else if (char === "\x7f" || char === "\b") keys.push({ kind: "backspace" });
    else if (char >= " ") keys.push({ kind: "char", char });
    at += char.length;
  }
  return { keys, rest: "" };
}

export type ListState = {
  choices: readonly string[];
  index: number;
  status: "active" | "picked" | "cancelled";
};

export function reduceListKey(state: ListState, key: PromptKey): ListState {
  if (state.status !== "active") return state;
  const count = state.choices.length;
  if (key.kind === "cancel") return { ...state, status: "cancelled" };
  if (key.kind === "enter") return count === 0 ? state : { ...state, status: "picked" };
  if (count === 0) return state;
  if (key.kind === "up") return { ...state, index: (state.index - 1 + count) % count };
  if (key.kind === "down") return { ...state, index: (state.index + 1) % count };
  return state;
}

export type TextState = { value: string; status: "active" | "submitted" | "cancelled" };

export function reduceTextKey(state: TextState, key: PromptKey): TextState {
  if (state.status !== "active") return state;
  if (key.kind === "cancel") return { ...state, status: "cancelled" };
  if (key.kind === "enter") return { ...state, status: "submitted" };
  if (key.kind === "backspace") return { ...state, value: state.value.slice(0, -1) };
  if (key.kind === "char") return { ...state, value: state.value + key.char };
  return state;
}

type PromptOutput = { isTTY?: boolean; write(text: string): void };

export type PromptInput = {
  isTTY?: boolean;
  setRawMode?(mode: boolean): void;
  /** Start reading; the returned function stops listening and pauses the input. */
  listen(onData: (chunk: Buffer) => void, onEnd: () => void): () => void;
};

export type PromptIo = {
  input: PromptInput;
  output: PromptOutput;
  error: PromptOutput;
  env: Record<string, string | undefined>;
  exit(code: number): never;
};

type PromptOptions = {
  /** What to do instead of answering, after `cancelled: ` on stderr. */
  ways: string;
  /** Printed when there is no terminal to ask on. */
  unavailable: Failure;
  output?: PromptOutput;
  io?: PromptIo;
};

function processInput(): PromptInput {
  return {
    isTTY: process.stdin.isTTY,
    setRawMode: (mode) => {
      process.stdin.setRawMode?.(mode);
    },
    listen(onData, onEnd) {
      const data = (chunk: Buffer) => onData(chunk);
      const end = () => onEnd();
      process.stdin.on("data", data);
      process.stdin.on("end", end);
      process.stdin.resume();
      return () => {
        process.stdin.off("data", data);
        process.stdin.off("end", end);
        process.stdin.pause();
      };
    },
  };
}

function streams(output: PromptOutput | undefined, io: PromptIo | undefined, defaultOutput: PromptOutput): PromptIo {
  if (io) return io;
  return {
    input: processInput(),
    output: output ?? defaultOutput,
    error: process.stderr,
    env: process.env,
    exit: (code) => process.exit(code),
  };
}

function printFailure(io: PromptIo, failure: Failure): never {
  const style = { color: colorWanted(Boolean(io.error.isTTY), io.env) };
  for (const line of formatFailure(failure, style)) io.error.write(`${line}\n`);
  return io.exit(1);
}

function cancelPrompt(io: PromptIo, ways: string): never {
  const mark = painter(colorWanted(Boolean(io.error.isTTY), io.env))("31")("✗");
  io.error.write(`${mark} cancelled: ${ways}\n`);
  return io.exit(130);
}

/** Raw mode and listeners start before the prompt is drawn, so a key sent as soon as it is visible is read raw. */
function startKeys(io: PromptIo, handle: (key: PromptKey) => boolean): Promise<void> {
  return new Promise((resolve) => {
    let rest = "";
    let done = false;
    let stop = () => {};
    const finish = () => {
      if (done) return;
      done = true;
      stop();
      io.input.setRawMode?.(false);
      resolve();
    };
    const onData = (chunk: Buffer) => {
      const parsed = parsePromptKeys(rest + chunk.toString("utf8"));
      rest = parsed.rest;
      for (const key of parsed.keys) {
        if (handle(key)) {
          finish();
          return;
        }
      }
    };
    const onEnd = () => {
      handle({ kind: "cancel" });
      finish();
    };
    io.input.setRawMode?.(true);
    stop = io.input.listen(onData, onEnd);
  });
}

function interactive(io: PromptIo): boolean {
  return Boolean(io.input.isTTY && io.output.isTTY);
}

export async function promptList(
  question: string,
  choices: readonly string[],
  options: PromptOptions & { initial?: number },
): Promise<number> {
  const io = streams(options.output, options.io, process.stdout);
  if (!interactive(io)) return printFailure(io, options.unavailable);
  const start = Math.min(Math.max(options.initial ?? 0, 0), Math.max(choices.length - 1, 0));
  let state: ListState = { choices, index: start, status: "active" };
  const draw = (first: boolean) => {
    if (!first) io.output.write(`\x1b[${choices.length}A`);
    for (const [at, choice] of choices.entries())
      io.output.write(`${first ? "" : "\x1b[2K"}${at === state.index ? "›" : " "} ${choice}\n`);
  };
  const keys = startKeys(io, (key) => {
    const next = reduceListKey(state, key);
    const moved = next.index !== state.index;
    state = next;
    if (moved) draw(false);
    return state.status !== "active";
  });
  io.output.write(`? ${question}\n`);
  draw(true);
  await keys;
  if (state.status === "cancelled") return cancelPrompt(io, options.ways);
  return state.index;
}

export async function promptConfirm(question: string, fallback: boolean, options: PromptOptions): Promise<boolean> {
  const io = streams(options.output, options.io, process.stderr);
  if (!interactive(io)) return printFailure(io, options.unavailable);
  let state: TextState = { value: "", status: "active" };
  const keys = startKeys(io, (key) => {
    const next = reduceTextKey(state, key);
    if (key.kind === "char") io.output.write(key.char);
    else if (key.kind === "backspace" && next.value.length < state.value.length) io.output.write("\b \b");
    state = next;
    return state.status !== "active";
  });
  io.output.write(`? ${question} [${fallback ? "Y/n" : "y/N"}] `);
  await keys;
  io.output.write("\n");
  if (state.status === "cancelled") return cancelPrompt(io, options.ways);
  const answer = state.value.trim();
  if (answer === "") return fallback;
  if (/^y/i.test(answer)) return true;
  if (/^n/i.test(answer)) return false;
  return fallback;
}

export async function promptText(question: string, fallback: string, options: PromptOptions): Promise<string> {
  const io = streams(options.output, options.io, process.stdout);
  if (!interactive(io)) return printFailure(io, options.unavailable);
  let state: TextState = { value: "", status: "active" };
  const keys = startKeys(io, (key) => {
    const next = reduceTextKey(state, key);
    if (key.kind === "char") io.output.write(key.char);
    else if (key.kind === "backspace" && next.value.length < state.value.length) io.output.write("\b \b");
    state = next;
    return state.status !== "active";
  });
  io.output.write(`? ${question} (${fallback}) `);
  await keys;
  io.output.write("\n");
  if (state.status === "cancelled") return cancelPrompt(io, options.ways);
  const answer = state.value.trim();
  return answer === "" ? fallback : answer;
}
