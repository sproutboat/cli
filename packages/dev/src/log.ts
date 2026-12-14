import { AsyncLocalStorage } from "node:async_hooks";

export type DevLogEvent =
  | {
      kind: "info" | "warn" | "error";
      message: string;
      /** Set on the one line that says a toolchain download is starting, so a CLI can print it as a status line. */
      toolchainDownload?: true;
    }
  | { kind: "output"; stream: "stdout" | "stderr"; worker: string; line: string };

export type DevLog = (event: DevLogEvent) => void;

const scope = new AsyncLocalStorage<DevLog>();

/** The CLI prints; a library caller of the engine routes every line through `createDevEngine`'s `log` instead. */
export const consoleLog: DevLog = (event) => {
  if (event.kind === "warn") console.warn(event.message);
  else if (event.kind === "error") console.error(event.message);
  else if (event.kind === "info") console.log(event.message);
};

let fallback: DevLog = consoleLog;

/** Where events go outside a `withLog` scope: the CLI sets its own once at startup. */
export function setDefaultLog(log: DevLog): void {
  fallback = log;
}

export function emitLog(event: DevLogEvent): void {
  (scope.getStore() ?? fallback)(event);
}

export function withLog<T>(log: DevLog, run: () => Promise<T>): Promise<T> {
  return scope.run(log, run);
}
