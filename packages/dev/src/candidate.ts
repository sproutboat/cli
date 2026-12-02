/**
 * One candidate: a compiled sprout with its own broker, started on a private loopback port. `launchCandidate` is the half
 * every dev path shares (the project directory of `sproutboat dev` and a bundle given to the engine), after each has
 * produced its binary and bindings its own way.
 */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createBroker, listen, listenTransfers, type Bindings } from "@sproutboat/wire";
import { candidatePort, type Running } from "./host";
import type { DevLog } from "./log";

/** Where the sprout's stdout and stderr go: the terminal (`sproutboat dev`) or, line by line, the caller's log. */
export type SproutOutput = "inherit" | { log: DevLog; worker: string };

export type LaunchInput = {
  sproutPath: string;
  /** Holds the binary and, for a project, an `assets/` directory the broker serves `env.ASSETS` from. Removed when the candidate stops. */
  artifactDir: string;
  /** Broker state: KV, R2 metadata, Durable Objects and queues in `state.sqlite`, D1 in `d1/`, pinned resources in `resources/`. */
  stateDir: string;
  /**
   * Account-level resources pinned by id (a KV namespace, a D1 database, an R2 bucket, a queue), shared by every worker that
   * names the same id. Default `<stateDir>/resources`. The engine points every worker at one directory here while each
   * worker keeps its own `stateDir`, so Durable Object storage and alarms are per worker.
   */
  resourceDir?: string;
  bindings: Partial<Bindings> | undefined;
  secrets: Record<string, string>;
  /** The sprout's private loopback port. Absent: picked here, as late as possible (after the compile), so it is not taken meanwhile. */
  port?: number;
  token: string;
  output: SproutOutput;
  /** What the sprout inherits. Default: this process's whole environment (`sproutboat dev`). The engine passes a minimal one. */
  env?: Record<string, string | undefined>;
};

async function pumpLines(stream: ReadableStream<Uint8Array>, emit: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for await (const chunk of stream) {
      pending += decoder.decode(chunk, { stream: true });
      let at = pending.indexOf("\n");
      while (at >= 0) {
        emit(pending.slice(0, at).replace(/\r$/, ""));
        pending = pending.slice(at + 1);
        at = pending.indexOf("\n");
      }
    }
  } catch {
    // The process was killed mid-write: what is left is not a line.
  }
  if (pending.length > 0) emit(pending);
}

export function launchCandidate(input: LaunchInput): Running {
  let dispatchEnabled = false;
  const port = input.port ?? candidatePort();
  const assetsDir = resolve(input.artifactDir, "assets");
  const broker = createBroker({
    db: resolve(input.stateDir, "state.sqlite"),
    dataDir: resolve(input.stateDir, "d1"),
    resourceDir: input.resourceDir ?? resolve(input.stateDir, "resources"),
    token: input.token,
    bindings: input.bindings,
    secrets: input.secrets,
    sproutUrl: `http://127.0.0.1:${port}/`,
    assetsDir: existsSync(assetsDir) ? assetsDir : undefined,
    dispatchEnabled: () => dispatchEnabled,
  });
  let server: ReturnType<typeof listen> | undefined;
  let transferServer: ReturnType<typeof listenTransfers> | undefined;
  try {
    server = listen(broker, "127.0.0.1", 0);
    transferServer = listenTransfers(broker, "127.0.0.1", 0);
  } catch (error) {
    server?.stop();
    broker.close();
    throw error;
  }
  const inherit = input.output === "inherit";
  let sprout: Bun.Subprocess;
  try {
    sprout = Bun.spawn([input.sproutPath], {
      cwd: dirname(input.sproutPath),
      env: {
        ...(input.env ?? process.env),
        PORT: String(port),
        SB_BROKER_PORT: String(server!.port),
        SB_BROKER_TOKEN: input.token,
      },
      stdout: inherit ? "inherit" : "pipe",
      stderr: inherit ? "inherit" : "pipe",
    });
  } catch (error) {
    server?.stop();
    transferServer?.stop();
    broker.close();
    throw error;
  }
  if (input.output !== "inherit") {
    const { log, worker } = input.output;
    if (sprout.stdout instanceof ReadableStream)
      void pumpLines(sprout.stdout, (line) => log({ kind: "output", stream: "stdout", worker, line }));
    if (sprout.stderr instanceof ReadableStream)
      void pumpLines(sprout.stderr, (line) => log({ kind: "output", stream: "stderr", worker, line }));
  }
  return {
    sprout,
    sproutPath: input.sproutPath,
    artifactDir: input.artifactDir,
    broker,
    stopBroker: () => {
      server?.stop();
      transferServer?.stop();
      broker.close();
    },
    expected: false,
    port,
    transferPort: transferServer?.port,
    enableDispatch: () => {
      dispatchEnabled = true;
    },
    disableDispatch: () => {
      dispatchEnabled = false;
    },
  };
}

export async function prepareStateDir(stateDir: string): Promise<void> {
  await mkdir(stateDir, { recursive: true });
}
