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
import { classifyBuildError, DevBuildError } from "./errors";
import { candidatePort, DevHost, stopCandidate, waitUntilReady, type Running } from "./host";
import { withLog, type DevLog, type DevLogEvent } from "./log";
import { compileSprout, loadPrelude } from "./compile";
import { ensureBearssl } from "./bearssl";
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
  stop(): Promise<void>;
}

export interface DevEngine {
  /** Resolves when the first build serves; rejects with `EmitError` (the Cloud would refuse this upload), `DevBuildError` or `DevEngineUnavailable`. */
  serve(worker: DevWorkerInput): Promise<DevWorker>;
  /** Stops every worker and everything the engine started. */
  close(): Promise<void>;
}

const wildcard = new Set(["0.0.0.0", "::", "[::]"]);

function secretsOf(input: { metadata: Input; secrets?: Record<string, string> }) {
  // A metadata that does not parse is refused by emit with its proper error; here it only has no secret values.
  const parsed = validateMetadata(input.metadata);
  const carried = parsed.ok ? Object.fromEntries(secretValues(parsed.value)) : {};
  return { ...carried, ...input.secrets };
}

const unitName = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, "_");

export async function createDevEngine(options: DevEngineOptions): Promise<DevEngine> {
  const report = await checkDevToolchain();
  if (!report.ok) throw report.problems[0]!;
  const log: DevLog = options.log ?? (() => {});
  const stateDir = resolve(options.stateDir);
  const buildDir = resolve(options.buildDir);
  await mkdir(stateDir, { recursive: true });
  await mkdir(buildDir, { recursive: true });
  const workers = new Map<string, DevWorker>();
  const names = new Set<string>();
  const serving = new Set<Promise<unknown>>();
  let closed = false;

  async function build(name: string, input: DevWorkerUpdate, port: number): Promise<Running> {
    const candidateDir = resolve(buildDir, "candidates", `${Date.now()}-${randomUUID().slice(0, 8)}`);
    const unitsDir = resolve(buildDir, "units", unitName(name));
    const secrets = secretsOf(input);
    let stage: "compile" | "start" = "compile";
    try {
      return await withLog(log, async () => {
        const prelude = await loadPrelude("broker");
        const now = new Date();
        const emitted = await emitForCloud(
          { modules: input.modules, metadata: input.metadata },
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
        });
        log({ kind: "info", message: `${name}: compiled in ${((performance.now() - started) / 1000).toFixed(1)} s` });
        stage = "start";
        return launchCandidate({
          sproutPath,
          artifactDir: candidateDir,
          stateDir,
          // SAFETY: emit derives the shape the broker reads; the only difference is `kind` typed as string.
          bindings: emitted.bindings.runtime as Partial<Bindings>,
          secrets,
          port,
          token: randomUUID(),
          output: { log, worker: name },
        });
      });
    } catch (error) {
      await rm(candidateDir, { recursive: true, force: true });
      throw error instanceof Error ? classifyBuildError(error, stage) : new DevBuildError(stage, String(error));
    }
  }

  function serve(input: DevWorkerInput): Promise<DevWorker> {
    const task = serveWorker(input);
    serving.add(task);
    const settle = () => serving.delete(task);
    task.then(settle, settle);
    return task;
  }

  async function serveWorker(input: DevWorkerInput): Promise<DevWorker> {
    if (closed) throw new Error("the dev engine is closed");
    if (names.has(input.name)) throw new Error(`a worker named ${input.name} is already served by this engine`);
    // Reserved at once: two serves of one name must not both build.
    names.add(input.name);
    try {
      const running = await build(input.name, input, candidatePort());
      try {
        await waitUntilReady(running);
      } catch (error) {
        stopCandidate(running);
        throw error instanceof Error ? classifyBuildError(error, "start") : new DevBuildError("start", String(error));
      }
      if (closed) {
        stopCandidate(running);
        throw new Error("the dev engine is closed");
      }
      running.enableDispatch();
      const bind = input.host ?? "127.0.0.1";
      const host = DevHost.start({ host: bind, port: input.port ?? 0, running, log, onExit: input.onExit });
      const shown = wildcard.has(bind) ? "127.0.0.1" : bind.includes(":") ? `[${bind}]` : bind;
      let secrets = input.secrets;
      let chain: Promise<unknown> = Promise.resolve();
      let stopped = false;
      const worker: DevWorker = {
        name: input.name,
        url: `http://${shown}:${host.port}`,
        update(next) {
          const run = chain.then(async () => {
            if (stopped || closed) throw new Error(`${input.name} is stopped`);
            const startedAt = performance.now();
            const nextSecrets = next.secrets ?? secrets;
            const candidate = await build(input.name, { ...next, secrets: nextSecrets }, candidatePort());
            try {
              await waitUntilReady(candidate);
            } catch (error) {
              stopCandidate(candidate);
              throw error instanceof Error
                ? classifyBuildError(error, "start")
                : new DevBuildError("start", String(error));
            }
            if (stopped || closed) {
              stopCandidate(candidate);
              throw new Error(`${input.name} is stopped`);
            }
            host.swap(candidate);
            secrets = nextSecrets;
            return { editToReadyMs: Math.round(performance.now() - startedAt) };
          });
          chain = run.catch(() => {});
          return run;
        },
        async stop() {
          if (stopped) return;
          stopped = true;
          workers.delete(input.name);
          names.delete(input.name);
          host.stop();
          await chain;
        },
      };
      workers.set(input.name, worker);
      return worker;
    } catch (error) {
      names.delete(input.name);
      throw error;
    }
  }

  return {
    serve,
    async close() {
      closed = true;
      await Promise.allSettled([...serving]);
      await Promise.all([...workers.values()].map((worker) => worker.stop()));
    },
  };
}

export { ENGINE_API, DevEngineUnavailable };
