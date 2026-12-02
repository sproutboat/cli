/**
 * Sproutboat's local dev engine as a library: serve a Worker as the Cloud runs it (its emitter, the Porffor compiler, the
 * runtime) from the "modules plus Cloudflare metadata" an upload carries. No `process.exit`, no signal handlers, no console
 * output (lines arrive through `log`), no fixed paths, and only the PIDs it spawned are ever killed.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import {
  ASSETS_STORE_MIN_DATE,
  WORKERS_COMPAT_FLOOR,
  emitForCloud,
  secretValues,
  validateMetadata,
  type Input,
  type ModuleInput,
} from "@sproutboat/emit";
import { reachesSubtle } from "@sproutboat/runtime";
import type { Bindings } from "@sproutboat/wire";
import { launchCandidate } from "./candidate";
import { checkDevToolchain } from "./check";
import { classifyBuildError, DevBuildError, DevEngineError } from "./errors";
import { DevHost, stopCandidate, waitUntilReady, type Running } from "./host";
import { withLog, type DevLog, type DevLogEvent } from "./log";
import { compileSprout, loadPrelude } from "./compile";
import { ensureBearssl } from "./bearssl";
import { pinResourceIds } from "./pin-ids";
import { resourceDirectory, resourceFile } from "./resources";
import { DevEngineUnavailable, ENGINE_API } from "./unavailable.js";

export type DevModule = ModuleInput;

export type DevEngineOptions = {
  /** Broker state: KV, D1, R2, Durable Objects and queues. Kept between runs, so a worker finds its data again. */
  stateDir: string;
  /** Compile units and candidate binaries. One engine per directory at a time. */
  buildDir: string;
  /** Every line the engine has: progress, warnings, toolchain downloads and each worker's stdout and stderr. */
  log?: (event: DevLogEvent) => void;
  /** The newest compatibility date to accept. Default: today (UTC), as the Cloud's builder does. */
  maxCompatibilityDate?: string;
};

export type DevWorkerInput = {
  /** Unique within the engine; names the worker in `log` and its compile units. */
  name: string;
  modules: DevModule[];
  /** Cloudflare script-upload metadata, as the Cloud takes it. */
  metadata: Input;
  /** Values for secrets, by name. A `secret_text` binding that carries its own `text` works too. */
  secrets?: Record<string, string>;
  /** 0 or absent: pick a free port. */
  port?: number;
  /** Default 127.0.0.1. */
  host?: string;
  /** The sprout exited on its own (a crash, not a replacement). The worker stays down until the next `update`. */
  onExit?: (code: number) => void;
};

export type DevWorkerUpdate = Pick<DevWorkerInput, "modules" | "metadata"> & Pick<Partial<DevWorkerInput>, "secrets">;

export interface DevWorker {
  readonly name: string;
  /** Stable across updates: the proxy owns it. */
  readonly url: string;
  /**
   * Compile the new build beside the running one and switch when it serves (make-before-break). If it does not build or
   * start, the old build keeps serving and this rejects. Updates to one worker run one at a time.
   */
  update(next: DevWorkerUpdate): Promise<{ editToReadyMs: number }>;
  /** Stops serving and aborts an update in flight (a C build already started runs to its end). Resolves when the sprout is
   * gone and its files removed; the name is free only then. One promise for every call; `update` after it rejects with
   * `DevEngineError` (`worker-stopped`). A host killed without `stop` orphans its sprouts: stop workers before exiting. */
  stop(): Promise<void>;
}

export interface DevEngine {
  /** The state directory this engine was created with, resolved. */
  readonly stateDir: string;
  /**
   * The SQLite file behind a KV namespace, D1 database or R2 bucket that a Worker pins by id (`namespace_id`, `id`,
   * `bucket_name`), for the id as the metadata carries it. A host applies D1 migrations to this file before, or while, the
   * Worker runs; the broker opens the same one. The directory is shared by every worker of the engine.
   */
  resourceFile(id: string): string;
  /**
   * Resolves when the first build serves; rejects with `EmitError` (the Cloud would refuse this upload), `DevBuildError`,
   * `DevEngineUnavailable`, or `DevEngineError` (`invalid-name`, `name-in-use`, `engine-closed`, `port-in-use`).
   */
  serve(worker: DevWorkerInput): Promise<DevWorker>;
  /** Stops every worker and everything the engine started, and waits for the processes to exit. */
  close(): Promise<void>;
}

const wildcard = new Set(["0.0.0.0", "::", "[::]"]);

function secretsOf(input: { metadata: Input; secrets?: Record<string, string> }) {
  // A metadata that does not parse is refused by emit with its proper error; here it only has no secret values.
  const parsed = validateMetadata(input.metadata);
  const carried = parsed.ok ? Object.fromEntries(secretValues(parsed.value)) : {};
  return { ...carried, ...input.secrets };
}

const MAX_NAME_FILE = 200;

/**
 * The directory name a worker's units and state live under. One-to-one on every file system: only lowercase letters, digits
 * and `-` stand for themselves; anything else, uppercase letters included (`App` and `app` are one directory on macOS),
 * is `_<hex code point>_`, so `a/b` and `a_b` cannot meet.
 */
export function workerDirName(name: string): string {
  if (!name || name === "." || name === "..")
    throw new DevEngineError("invalid-name", `${JSON.stringify(name)} is not a usable worker name`);
  let out = "";
  for (const char of name) out += /[a-z0-9-]/.test(char) ? char : `_${char.codePointAt(0)!.toString(16)}_`;
  if (out.length > MAX_NAME_FILE)
    throw new DevEngineError("invalid-name", `the worker name is too long (${name.length} characters)`);
  return out;
}

/** The little the sprout needs from the machine. Everything it knows about the Worker comes from the build and the broker. */
function sproutEnvironment() {
  const picked = (["PATH", "HOME", "TMPDIR", "LANG"] as const).flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value] as const];
  });
  return Object.fromEntries(picked);
}

export async function createDevEngine(options: DevEngineOptions): Promise<DevEngine> {
  const report = await checkDevToolchain();
  if (!report.ok) throw report.problems[0]!;
  const log: DevLog = options.log ?? (() => {});
  const stateDir = resolve(options.stateDir);
  const buildDir = resolve(options.buildDir);
  await mkdir(stateDir, { recursive: true });
  await mkdir(buildDir, { recursive: true });
  // Each worker's broker has its own `state.sqlite` (Durable Object storage and alarms, which are keyed by class and id only,
  // so two workers sharing one would read each other's objects and fire each other's alarms) and its own `d1/` for bare D1
  // bindings. Resources pinned by id (a KV namespace, a D1 database, an R2 bucket, a queue) are shared, as on Cloudflare.
  const resourceDir = resourceDirectory(stateDir);
  const workerStateDir = (name: string) => resolve(stateDir, "workers", workerDirName(name));
  const names = new Set<string>();
  const workers = new Map<string, DevWorker>();
  const serving = new Set<Promise<unknown>>();
  const closing = new AbortController();
  let closed = false;

  /** Stop a candidate and wait until its process is gone and its directory removed. */
  async function retire(running: Running): Promise<void> {
    stopCandidate(running);
    await running.sprout.exited;
    await rm(running.artifactDir, { recursive: true, force: true });
  }

  async function build(name: string, input: DevWorkerUpdate, signal: AbortSignal): Promise<Running> {
    const candidateDir = resolve(buildDir, "candidates", `${Date.now()}-${randomUUID().slice(0, 8)}`);
    const unitsDir = resolve(buildDir, "units", workerDirName(name));
    const secrets = secretsOf(input);
    let stage: "compile" | "start" = "compile";
    try {
      return await withLog(log, async () => {
        const prelude = await loadPrelude("broker");
        const now = new Date();
        const emitted = await emitForCloud(
          { modules: input.modules, metadata: pinResourceIds(input.metadata) },
          {
            name,
            prelude,
            transport: "broker",
            extraSecretNames: Object.keys(secrets),
            validation: {
              now,
              maxCompatibilityDate: options.maxCompatibilityDate ?? now.toISOString().slice(0, 10),
              compatibilityFloor: WORKERS_COMPAT_FLOOR,
              assetStoreMinDate: ASSETS_STORE_MIN_DATE,
            },
          },
        );
        for (const warning of emitted.warnings) log({ kind: "warn", message: `${name}: ${warning}` });
        const tls = reachesSubtle(emitted.bundled) ? await ensureBearssl({ target: "host" }) : null;
        const sproutPath = resolve(candidateDir, "sprout");
        const started = performance.now();
        await compileSprout({
          sourcePath: resolve(unitsDir, "index.js"),
          // Stable across updates and runs, so Porffor reuses the C units that did not change.
          generatedPath: resolve(unitsDir, "sprout.generated.js"),
          generatedSource: emitted.source,
          outPath: sproutPath,
          // SAFETY: the wrapper only JSON.stringifies vars into `const env = ...`, as emit's own call does.
          vars: emitted.bindings.runtime.vars as Record<string, string>,
          bindings: emitted.bindings.runtime,
          compatibilityDate: emitted.metadata.compatibility_date,
          transport: "broker",
          appName: name,
          target: "host",
          optimize: "dev",
          // The broker transport links no BearSSL of its own: only crypto.subtle needs it.
          extraLink: tls ? tls.objects.slice(0, -1) : [],
          extraCflags: tls ? ["-I", tls.includeDir] : [],
          signal,
        });
        signal.throwIfAborted();
        log({ kind: "info", message: `${name}: compiled in ${((performance.now() - started) / 1000).toFixed(1)} s` });
        stage = "start";
        const own = workerStateDir(name);
        await mkdir(own, { recursive: true });
        // The candidate's port is picked inside the launch, after the compile: a port picked before it is free for minutes.
        return launchCandidate({
          sproutPath,
          artifactDir: candidateDir,
          stateDir: own,
          resourceDir,
          // SAFETY: emit derives the shape the broker reads; the only difference is `kind` typed as string.
          bindings: emitted.bindings.runtime as Partial<Bindings>,
          secrets,
          token: randomUUID(),
          output: { log, worker: name },
          env: sproutEnvironment(),
        });
      });
    } catch (error) {
      await rm(candidateDir, { recursive: true, force: true });
      throw error instanceof Error ? classifyBuildError(error, stage) : new DevBuildError(stage, String(error));
    }
  }

  /** A candidate that must be ready before it serves; one that is not is gone (process and directory) before this throws. */
  async function ready(candidate: Running): Promise<void> {
    try {
      await waitUntilReady(candidate);
    } catch (error) {
      await retire(candidate);
      throw error instanceof Error ? classifyBuildError(error, "start") : new DevBuildError("start", String(error));
    }
  }

  function serve(input: DevWorkerInput): Promise<DevWorker> {
    const task = serveWorker(input);
    serving.add(task);
    const settle = () => serving.delete(task);
    task.then(settle, settle);
    return task;
  }

  const closedError = () => new DevEngineError("engine-closed", "the dev engine is closed");

  async function serveWorker(input: DevWorkerInput): Promise<DevWorker> {
    if (closed) throw closedError();
    const { name } = input;
    workerDirName(name); // refuses a name that cannot be a directory, before anything is reserved
    if (names.has(name))
      throw new DevEngineError("name-in-use", `a worker named ${name} is already served by this engine`);
    // Reserved at once: two serves of one name must not both build. Released only once the worker is fully gone.
    names.add(name);
    try {
      const running = await build(name, input, closing.signal);
      await ready(running);
      if (closed) {
        await retire(running);
        throw closedError();
      }
      running.enableDispatch();
      const bind = input.host ?? "127.0.0.1";
      let host: DevHost;
      try {
        host = DevHost.start({ host: bind, port: input.port ?? 0, running, log, onExit: input.onExit });
      } catch (error) {
        // DevHost already stopped the candidate; wait for it to be gone.
        await retire(running);
        if (error instanceof Error && "code" in error && error.code === "EADDRINUSE")
          throw new DevEngineError("port-in-use", `${bind}:${input.port} is already in use`, { cause: error });
        throw error;
      }
      const shown = wildcard.has(bind) ? "127.0.0.1" : bind.includes(":") ? `[${bind}]` : bind;
      let secrets = input.secrets;
      let chain: Promise<unknown> = Promise.resolve();
      let stopping: Promise<void> | undefined;
      const stopped = new AbortController();
      const gone = () => new DevEngineError("worker-stopped", `${name} is stopped`);
      // Aborts an update's compile when the worker is stopped or the engine closes.
      const cancel = AbortSignal.any([stopped.signal, closing.signal]);
      const worker: DevWorker = {
        name,
        url: `http://${shown}:${host.port}`,
        update(next) {
          const run = chain.then(async () => {
            if (stopping || closed) throw stopping ? gone() : closedError();
            const startedAt = performance.now();
            const nextSecrets = next.secrets ?? secrets;
            const candidate = await build(name, { ...next, secrets: nextSecrets }, cancel);
            await ready(candidate);
            if (stopping || closed) {
              await retire(candidate);
              throw stopping ? gone() : closedError();
            }
            const previous = host.running;
            host.swap(candidate);
            secrets = nextSecrets;
            await retire(previous);
            return { editToReadyMs: Math.round(performance.now() - startedAt) };
          });
          chain = run.catch(() => {});
          return run;
        },
        // One promise for every caller (`close()` included): a second caller does not return before the first has finished.
        stop() {
          stopping ??= (async () => {
            try {
              stopped.abort(gone());
              host.stop();
              // The name stays taken until the update in flight (aborted above) has cleaned up after itself and the last
              // candidate's process is gone: a `serve` of this name meanwhile would share its state dir and units.
              await chain;
              await retire(host.running);
            } finally {
              workers.delete(name);
              names.delete(name);
            }
          })();
          return stopping;
        },
      };
      workers.set(name, worker);
      return worker;
    } catch (error) {
      names.delete(name);
      throw error;
    }
  }

  return {
    stateDir,
    resourceFile: (id) => resourceFile(stateDir, id),
    serve,
    async close() {
      closed = true;
      closing.abort(closedError());
      await Promise.allSettled(serving);
      await Promise.all([...workers.values()].map((worker) => worker.stop()));
    },
  };
}

export { ENGINE_API, DevEngineUnavailable };
