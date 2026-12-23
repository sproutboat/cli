import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { emitLog } from "@sproutboat/dev/log";

/** The lock folders this process holds. A signal ends a process without running its `finally` blocks. */
const held = new Set<string>();

/** Take a lock: make its folder, or throw EEXIST. Synchronous, so no signal is handled between the folder and the note. */
export function holdLock(path: string): void {
  mkdirSync(path);
  held.add(path);
}

/** Release a lock. Synchronous too: a handler that ran after the folder went could remove the next build's lock. */
export function dropLock(path: string): void {
  rmSync(path, { recursive: true, force: true });
  held.delete(path);
}

/**
 * `nohup` and a script's `&` start a process with signals ignored, and a handler would undo that. Linux says which ones.
 * macOS does not, so there it goes by what `nohup` does: neither output is a terminal.
 */
function isIgnored(signal: NodeJS.Signals): boolean {
  try {
    const mask = /^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
    return mask !== undefined && ((BigInt(`0x${mask}`) >> BigInt(constants.signals[signal] - 1)) & 1n) === 1n;
  } catch {
    return signal === "SIGHUP" && !process.stdout.isTTY && !process.stderr.isTTY;
  }
}

/**
 * From here on, Ctrl-C, SIGTERM and a closed terminal remove the held locks before they end the process, so the next build
 * does not wait for this one. Returns a function that undoes it. SIGKILL cannot be handled: its locks stay until they are old.
 */
export function cleanLocksOnSignal(): () => void {
  const signals = (["SIGINT", "SIGTERM", "SIGHUP"] as const).filter((signal) => !isIgnored(signal));
  const off = () => {
    for (const signal of signals) process.off(signal, end);
  };
  const end = (signal: NodeJS.Signals) => {
    for (const path of held) {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        /* the lock stays, as it would without a handler */
      }
    }
    // Without the handler the signal ends the process as usual: a shell loop stops on that, not on an exit code of 130.
    off();
    process.kill(process.pid, signal);
    process.exit(128 + constants.signals[signal]);
  };
  for (const signal of signals) process.on(signal, end);
  return off;
}

/** How the notice below starts: the CLI prints it as a status line. */
export const WAITING_FOR_BUILD = "waiting for another build: ";
const NOTICE_AFTER_MS = 5_000;

/** For a loop that waits for `lock`: call it on every round, and it says so once, after five seconds. */
export function lockWaitNotice(lock: string): () => void {
  const from = Date.now() + NOTICE_AFTER_MS;
  let said = false;
  return () => {
    if (said || Date.now() < from) return;
    said = true;
    emitLog({ kind: "warn", message: `${WAITING_FOR_BUILD}${lock}` });
  };
}
