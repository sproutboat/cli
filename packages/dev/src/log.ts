import { AsyncLocalStorage } from "node:async_hooks";

export type DevLogEvent =
  | { kind: "info" | "warn" | "error"; message: string }
  | { kind: "output"; stream: "stdout" | "stderr"; worker: string; line: string };

export type DevLog = (event: DevLogEvent) => void;

const scope = new AsyncLocalStorage<DevLog>();

/** The CLI prints; a library caller of the engine routes every line through `createDevEngine`'s `log` instead. */
const toConsole: DevLog = (event) => {
  if (event.kind === "warn") console.warn(event.message);
  else if (event.kind === "error") console.error(event.message);
  else if (event.kind === "info") console.log(event.message);
};

export function emitLog(event: DevLogEvent): void {
  (scope.getStore() ?? toConsole)(event);
}

export function withLog<T>(log: DevLog, run: () => Promise<T>): Promise<T> {
  return scope.run(log, run);
}
