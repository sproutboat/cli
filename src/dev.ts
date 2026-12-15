/**
 * #62: `sproutboat dev`, the project running on this machine and rebuilt on save: one project, one port, no control plane.
 * This is the CLI half (file watching, signals, console output, the project-directory build); the proxy, the candidate
 * swap, the broker and the sprout are @sproutboat/dev, the same code the library engine runs.
 */
import { existsSync, watch, type FSWatcher } from "node:fs";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { launchCandidate, prepareStateDir, type SproutOutput } from "@sproutboat/dev/candidate";
import { candidatePort, DevHost, stopCandidate, tcpReady, waitUntilReady, type Running } from "@sproutboat/dev/host";
import type { DevLog } from "@sproutboat/dev/log";
import { buildArtifact } from "./build";
import { type Bindings } from "./broker";
import { jsonObject, parseJsonValue } from "./json";
import { resolveDevVars } from "./env-file";
import { amber, colorEnabled } from "./style";
import { writeErr } from "./output";
import { createCommandOutput, type CommandOutput } from "./command-output";
import type { Verbosity } from "./host-output";
import { isBindingName, type SproutboatConfig } from "./config";
import { messageFailure, type Failure } from "./failure";

export { tcpReady, type Running };

const printLog: DevLog = (event) => {
  if (event.kind === "error") writeErr(amber(event.message));
  else if (event.kind === "warn") writeErr(event.message);
  else if (event.kind === "info") console.log(event.message);
};

const RUNTIME_LISTEN_PREFIX = "Porffor native fetch server listening on ";

export const isRuntimeListenLine = (line: string): boolean => line.startsWith(RUNTIME_LISTEN_PREFIX);

/** The candidate's own stdout and stderr line by line: the runtime's listen line is hidden by default and shown dim under --verbose. */
export function candidateOutput(
  io: CommandOutput,
  verbosity: Verbosity,
  worker: string,
  write: { out(line: string): void; err(line: string): void } = {
    out: (line) => void process.stdout.write(`${line}\n`),
    err: writeErr,
  },
): SproutOutput {
  return {
    worker,
    log: (event) => {
      if (event.kind !== "output") {
        printLog(event);
        return;
      }
      if (isRuntimeListenLine(event.line)) {
        if (verbosity === "verbose") io.detail(event.line);
        return;
      }
      if (event.stream === "stderr") write.err(event.line);
      else write.out(event.line);
    },
  };
}

const RESTART_DEBOUNCE_MS = 120;
const DEV_COMPILE_SESSION = randomUUID();

/** A failed dev start as one failure: the app exiting before it listens is not a stack trace to read. */
export function devFailure(error: Error): Failure {
  const message = error.message.split("\n")[0] ?? "dev failed";
  if (message === "candidate sprout exited before becoming ready")
    return {
      what: message,
      why: "the app stopped before it started listening; its output above says why",
      next: "sproutboat dev",
    };
  if (message === "candidate sprout did not become ready within 3s")
    return { what: message, why: "it did not start listening on its port within 3 seconds", next: "sproutboat dev" };
  if (message === "candidate stopped before becoming ready") return { what: message, next: "sproutboat dev" };
  return messageFailure(error.message);
}

export type DevInput = {
  projectDir: string;
  config: SproutboatConfig;
  sourcePath: string;
  source: string;
  port: number;
  host?: string;
  watch: boolean;
  /** `-q` and `--verbose` for the CLI's own lines; app output keeps its streams. */
  verbosity?: Verbosity;
  /** #275: `--env-file` paths (absolute), in order. Default: `.dev.vars`, else the `.env` files. */
  envFiles?: string[];
  envName?: string;
  /** Wrangler's secrets.required is in the config (wrangler.jsonc): `.dev.vars` is read for those names only (env-file.ts). */
  requiredSecrets?: boolean;
  rebuild: () => Promise<Pick<DevInput, "config" | "sourcePath" | "source">>;
  reuseSproutPath?: string;
  /** Test seam: production always uses the native artifact starter below. */
  candidateFactory?: (input: DevInput, port: number) => Promise<Running>;
  /** Test seam: avoid terminating Bun's test process on a simulated signal. */
  exitOnShutdown?: boolean;
  now?: () => number;
  onReload?: (timing: { editToReadyMs: number; downtimeMs: number }) => void;
};

export function isAssetOnlyRefresh(
  current: Pick<DevInput, "config" | "source">,
  next: Pick<DevInput, "config" | "source">,
): boolean {
  return next.source === current.source && JSON.stringify(next.config) === JSON.stringify(current.config);
}

/** Secrets for local dev (#275), by Wrangler's rules (env-file.ts): `.dev.vars` or the `.env` files, never both; the process
 * environment only with CLOUDFLARE_INCLUDE_PROCESS_ENV=true. A declared secret with no value is a warning, and `dev` still starts. */
export async function devSecrets(
  input: Pick<DevInput, "projectDir" | "envFiles" | "envName" | "config" | "requiredSecrets">,
  inherited: Record<string, string | undefined> = process.env,
): Promise<Record<string, string>> {
  const resolved = await resolveDevVars({
    projectDir: input.projectDir,
    envName: input.envName,
    envFiles: input.envFiles,
    declared: input.config.secrets ?? [],
    inherited,
    required: input.requiredSecrets,
    varNames: Object.keys(input.config.vars ?? {}),
  });
  for (const warning of resolved.warnings) writeErr(amber(`! ${warning}`));
  return resolved.values;
}

async function readBindings(artifactDir: string): Promise<Partial<Bindings> | undefined> {
  const path = resolve(artifactDir, "bindings.json");
  if (!existsSync(path)) return undefined;
  const record = jsonObject(parseJsonValue(await readFile(path, "utf8")));
  // SAFETY: written by `buildArtifact` in this process moments ago, from the
  // Bindings shape; the broker re-validates every field it reads anyway.
  return record as Partial<Bindings> | undefined;
}

async function start(input: DevInput, port: number, io: CommandOutput): Promise<Running> {
  const candidateDir = resolve(
    input.projectDir,
    ".sproutboat/dev-build",
    `${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  // Every entry of .dev.vars (or the .env files) is bound, declared or not, as Wrangler does; the names are baked into the build.
  const secrets = await devSecrets(input);
  const bound = [...new Set([...(input.config.secrets ?? []), ...Object.keys(secrets).filter(isBindingName)])];
  let artifact;
  try {
    artifact = await buildArtifact({
      projectDir: input.projectDir,
      config: bound.length === (input.config.secrets ?? []).length ? input.config : { ...input.config, secrets: bound },
      sourcePath: input.sourcePath,
      source: input.source,
      target: "host",
      // Never deployable, rebuilt on every edit: buy the iteration loop.
      optimize: "dev",
      reuseSproutPath: input.reuseSproutPath,
      outputDirectory: candidateDir,
      // Alpha 9 keys its C-unit cache by the entry's absolute path. Keep that
      // path fixed across saves while each candidate keeps its own binary.
      generatedPath: resolve(
        input.projectDir,
        ".sproutboat/dev-compile",
        `${process.pid}-${DEV_COMPILE_SESSION}`,
        "sprout.generated.js",
      ),
    });
  } catch (error) {
    await rm(candidateDir, { recursive: true, force: true });
    throw error;
  }
  const artifactDir = artifact.artifactDir;
  try {
    const stateDir = resolve(input.projectDir, ".sproutboat/dev");
    await prepareStateDir(stateDir);
    return launchCandidate({
      sproutPath: resolve(artifactDir, "sprout"),
      artifactDir,
      stateDir,
      bindings: await readBindings(artifactDir),
      secrets,
      port,
      token: "sproutboat-dev",
      output: candidateOutput(io, input.verbosity ?? "normal", input.config.name),
    });
  } catch (error) {
    await rm(candidateDir, { recursive: true, force: true });
    throw error;
  }
}

export async function runDev(input: DevInput): Promise<void> {
  let current = input;
  const now = input.now ?? Date.now;
  const io = createCommandOutput(
    { verbosity: input.verbosity ?? "normal", color: colorEnabled },
    { out: (line) => void process.stdout.write(`${line}\n`), err: writeErr },
  );
  const startCandidate = input.candidateFactory ?? ((candidate: DevInput, port: number) => start(candidate, port, io));
  io.info("project", current.projectDir);
  io.info("source", current.sourcePath);
  const first = await startCandidate(current, candidatePort());
  try {
    await waitUntilReady(first);
  } catch (error) {
    stopCandidate(first);
    throw error;
  }
  first.enableDispatch();
  // Keep the public port stable while candidates boot on private ports. This is
  // what lets a failed startup leave the last known-good process reachable.
  const host = DevHost.start({
    host: input.host,
    port: input.port,
    running: first,
    hasAssets: () => Boolean(current.config.assets),
    log: printLog,
  });
  io.step("ok", "running", `${input.config.name} on http://${input.host ?? "127.0.0.1"}:${input.port}`, {
    final: true,
  });
  if (input.watch) io.note("  watching for changes, ctrl-c to stop");

  let watchers: FSWatcher[] = [];
  let shuttingDown = false;
  let resolveShutdown: (() => void) | null = null;
  let pendingCandidate: Running | null = null;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const watcher of watchers) watcher.close();
    if (pendingCandidate) stopCandidate(pendingCandidate);
    host.stop();
    resolveShutdown?.();
    if (input.exitOnShutdown !== false) process.exit(0);
  };
  const signals = ["SIGINT", "SIGTERM"] as const;
  for (const signal of signals) process.on(signal, shutdown);
  let rebuildTask: Promise<void> | null = null;

  if (input.watch) {
    let pending: ReturnType<typeof setTimeout> | null = null;
    let rebuilding = false;
    let dirty = false;
    const resetWatchers = () => {
      for (const watcher of watchers) watcher.close();
      const next: FSWatcher[] = [
        watch(dirname(current.sourcePath), { recursive: true }, onChange),
        // Watch the containing directory as well: atomic-save editors replace
        // the config inode, which otherwise silently detaches a file watcher.
        watch(current.projectDir, { recursive: false }, onChange),
      ];
      if (current.config.assets) {
        const assets = resolve(current.projectDir, current.config.assets.directory);
        // The parent sees a generated directory being atomically replaced;
        // the directory watcher sees updates inside an existing snapshot.
        next.push(watch(dirname(assets), { recursive: false }, onChange));
        if (existsSync(assets)) next.push(watch(assets, { recursive: true }, onChange));
      }
      watchers = next;
    };
    const onChange = () => {
      dirty = true;
      if (pending !== null) clearTimeout(pending);
      // Editors write a file in several syscalls; one save should be one build.
      pending = setTimeout(() => {
        rebuildTask = (async () => {
          if (rebuilding || shuttingDown) return;
          rebuilding = true;
          try {
            dirty = false;
            const editStartedAt = now();
            const next = await current.rebuild();
            io.step("wait", "rebuilding", current.config.name);
            const assetOnly = isAssetOnlyRefresh(current, next);
            const candidate = await startCandidate(
              { ...current, ...next, reuseSproutPath: assetOnly ? host.running.sproutPath : undefined },
              candidatePort(),
            );
            pendingCandidate = candidate;
            if (shuttingDown) {
              stopCandidate(candidate);
              pendingCandidate = null;
              return;
            }
            try {
              await waitUntilReady(candidate);
            } catch (error) {
              stopCandidate(candidate);
              pendingCandidate = null;
              throw error;
            }
            if (shuttingDown) {
              stopCandidate(candidate);
              pendingCandidate = null;
              return;
            }
            // Only now is the public route switched. The old process stays up
            // through compilation and candidate startup.
            current = { ...current, ...next };
            pendingCandidate = null;
            const switchedAt = now();
            host.swap(candidate);
            resetWatchers();
            input.onReload?.({ editToReadyMs: switchedAt - editStartedAt, downtimeMs: now() - switchedAt });
            io.step("ok", "reloaded", `http://127.0.0.1:${input.port}`);
          } catch (cause) {
            // Keep the last good build serving; a typo should not take the
            // server down mid-edit.
            io.step("warn", "rebuild failed", "still serving the previous build");
            for (const line of String(cause instanceof Error ? cause.message : cause).split("\n"))
              writeErr(`  ${line}`);
          } finally {
            rebuilding = false;
            if (dirty && !shuttingDown) onChange();
          }
        })();
        void rebuildTask;
      }, RESTART_DEBOUNCE_MS);
    };
    resetWatchers();
  }

  // Watching, we stay up until a signal: a crashed sprout is something to fix
  // and save, not a reason to tear the whole session down. Without a watcher
  // there is nothing to wait for but this one process.
  if (input.watch) {
    await new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });
    // A signal can arrive while a candidate factory is building. Let that task
    // return its newly-created resources to the coordinator, which observes
    // `shuttingDown` and stops them, before declaring shutdown complete.
    await rebuildTask;
  } else {
    await host.running.sprout.exited;
    stopCandidate(host.running);
  }
  for (const signal of signals) process.off(signal, shutdown);
}
