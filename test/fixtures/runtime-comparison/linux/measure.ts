#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync, writeSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import {
  constants as osConstants,
  hostname,
  loadavg,
  machine,
  release,
  type as osType,
  version as kernelVersion,
} from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";

export const ROOT = resolve(import.meta.dir);
export const TOOLS = resolve(ROOT, "..", "tools");
export const NODE = join(TOOLS, "node");
export const WORKERD = join(TOOLS, "workerd");

export type Probe = {
  name?: string;
  path: string;
  method?: string;
  body?: string;
  signature?: string;
  status: number;
  expected: string;
  type: string;
};

let SEED = 0;
let REPEATS = 0;
let IDLE_SECONDS = 0;
let RATE = 0;
let REQUESTS = 0;
let WARMUP = 0;

function setting(name: string, defaultValue: number, low: number, high: number): number {
  const raw = process.env[name];
  const text = raw === undefined ? String(defaultValue) : raw.trim();
  if (!/^[+-]?\d(?:_?\d)*$/.test(text)) throw new Error(`invalid literal for int() with base 10: '${raw}'`);
  const value = Number(text.replace(/_/g, ""));
  if (!(low <= value && value <= high)) throw new Error(`${name} must be between ${low} and ${high}`);
  return value;
}

export function valueTag(value: any): string {
  return Object.prototype.toString.call(value);
}

export function sha256(path: string): string {
  const digest = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      digest.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return digest.digest("hex");
}

function version(binary: string): string {
  const result = Bun.spawnSync([binary, "--version"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`Command '${binary}' returned non-zero exit status ${result.exitCode}`);
  return (result.stdout.toString() + result.stderr.toString()).trim();
}

export function errorMessage(error: any): string {
  return error instanceof Error ? error.message : String(error);
}

function utf8Strict(buffer: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
}

export type RequestResult = {
  ok: boolean;
  ms: number;
  status?: number;
  error?: string;
};

export function request(port: number, probe: Probe): Promise<RequestResult> {
  const start = performance.now();
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (result: RequestResult) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    const body = Buffer.from(probe.body ?? "", "utf8");
    const headers: any = { "content-type": "application/json" };
    if ("signature" in probe && probe.signature !== undefined) headers["x-signature"] = probe.signature;
    headers["content-length"] = body.length;
    try {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: probe.method ?? "GET",
          path: probe.path,
          headers,
          agent: false,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let aborted = false;
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("aborted", () => {
            aborted = true;
            finish({ ok: false, ms: performance.now() - start, error: "IncompleteRead" });
          });
          response.on("end", () => {
            if (aborted) return;
            if (!response.complete) {
              finish({ ok: false, ms: performance.now() - start, error: "IncompleteRead" });
              return;
            }
            try {
              const text = utf8Strict(Buffer.concat(chunks));
              const status = response.statusCode ?? 0;
              const contentType = String(response.headers["content-type"] ?? "");
              const correct = status === probe.status && text === probe.expected && contentType.startsWith(probe.type);
              finish({ ok: correct, ms: performance.now() - start, status });
            } catch (error) {
              finish({ ok: false, ms: performance.now() - start, error: errorMessage(error) });
            }
          });
          response.on("error", (error) =>
            finish({ ok: false, ms: performance.now() - start, error: errorMessage(error) }),
          );
        },
      );
      req.setTimeout(5000, () => req.destroy(new Error("timed out")));
      req.on("error", (error) => finish({ ok: false, ms: performance.now() - start, error: errorMessage(error) }));
      req.end(body);
    } catch (error) {
      finish({ ok: false, ms: performance.now() - start, error: errorMessage(error) });
    }
  });
}

export function memory(pid: number): any {
  const values: any = {};
  try {
    for (const line of readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      if (parts[0] === "Rss:" || parts[0] === "Pss:") {
        values[parts[0].slice(0, -1) + "KiB"] = Number.parseInt(parts[1], 10);
      }
    }
  } catch {
    // Missing process or procfs behaves like the previous OSError catch.
  }
  return values;
}

export async function freePort(): Promise<number> {
  return await new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address instanceof Object ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

export async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => server.close(() => resolvePromise()));
  });
}

function cpuUsage(cgroup: string): number {
  const path = join("/sys/fs/cgroup", cgroup.replace(/^\/+/, ""), "cpu.stat");
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.startsWith("usage_usec ")) return Number.parseInt(line.trim().split(/\s+/)[1], 10);
  }
  throw new Error("StopIteration");
}

export async function load(
  port: number,
  probe: Probe,
  mixedProbe: Probe | undefined,
  currentPid: number,
  currentCgroup: string,
) {
  for (let i = 0; i < WARMUP; i++) {
    if (!(await request(port, probe)).ok) throw new Error("Warmup response failed validation");
    await Bun.sleep(1000 / RATE);
  }
  const samples: RequestResult[] = [];
  const memorySamples: Record<string, number>[] = [];
  let dropped = 0;
  const startCpu = cpuUsage(currentCgroup);
  const start = performance.now();
  const pending: Promise<RequestResult>[] = [];
  const waiters: (() => void)[] = [];
  let active = 0;
  const runLimited = async (candidate: Probe): Promise<RequestResult> => {
    while (active >= 32) await new Promise<void>((resolvePromise) => waiters.push(resolvePromise));
    active++;
    try {
      return await request(port, candidate);
    } finally {
      active--;
      const next = waiters.shift();
      if (next) next();
    }
  };
  for (let index = 0; index < REQUESTS; index++) {
    const due = start + (index / RATE) * 1000;
    await Bun.sleep(Math.max(0, due - performance.now()));
    if (performance.now() - due > 100) {
      dropped++;
      continue;
    }
    const candidate = mixedProbe && index % 10 === 0 ? mixedProbe : probe;
    pending.push(runLimited(candidate));
    if (index % Math.max(1, RATE) === 0) memorySamples.push(memory(currentPid));
  }
  for (const result of await Promise.all(pending)) samples.push(result);
  const elapsed = (performance.now() - start) / 1000;
  const usedCpu = cpuUsage(currentCgroup) - startCpu;
  const sortedMs = samples.map((sample) => sample.ms).sort((a, b) => a - b);
  const at = (fraction: number) => (sortedMs.length ? sortedMs[Math.floor(fraction * (sortedMs.length - 1))] : null);
  return {
    name: mixedProbe ? "mixed" : "order",
    offeredRate: RATE,
    scheduled: REQUESTS,
    generatorDropped: dropped,
    completed: samples.length,
    correct: samples.reduce((total, sample) => total + (sample.ok ? 1 : 0), 0),
    elapsedSeconds: elapsed,
    cpuUsec: usedCpu,
    samples,
    memorySamples,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    p99Ms: at(0.99),
  };
}

function pyString(value: string): string {
  let output = '"';
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    const code = value.charCodeAt(index);
    if (char === '"') output += '\\"';
    else if (char === "\\") output += "\\\\";
    else if (char === "\b") output += "\\b";
    else if (char === "\f") output += "\\f";
    else if (char === "\n") output += "\\n";
    else if (char === "\r") output += "\\r";
    else if (char === "\t") output += "\\t";
    else if (code >= 0x20 && code <= 0x7e) output += char;
    else output += "\\u" + code.toString(16).padStart(4, "0");
  }
  return output + '"';
}

export class PyFloat {
  constructor(readonly value: number) {}
}

export function pyFloat(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  if (Object.is(value, -0)) return "-0.0";
  const sign = value < 0 ? "-" : "";
  const match = Math.abs(value)
    .toExponential()
    .match(/^(\d)(?:\.(\d+))?e([+-])(\d+)$/);
  if (!match) return String(value);
  const digits = match[1] + (match[2] ?? "");
  const exponent = Number(match[3] + match[4]);
  const decpt = exponent + 1;
  if (exponent < -4 || exponent >= 16) {
    const mantissa = digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits;
    return `${sign}${mantissa}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
  }
  if (decpt <= 0) return `${sign}0.${"0".repeat(-decpt)}${digits}`;
  if (decpt >= digits.length) return `${sign}${digits}${"0".repeat(decpt - digits.length)}.0`;
  return `${sign}${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
}

export function pyJsonDumps(
  value: any,
  options: { indent?: number; floatKeys?: Set<string>; floatSubtrees?: Set<string> } = {},
): string {
  const floatKeys = options.floatKeys ?? new Set<string>();
  const floatSubtrees = options.floatSubtrees ?? new Set<string>();
  const indent = options.indent;
  const render = (item: any, depth: number, forceFloat: boolean): string => {
    if (item === null || item === undefined) return "null";
    if (item instanceof PyFloat) return pyFloat(item.value);
    const tag = valueTag(item);
    if (tag === "[object Boolean]") return item ? "true" : "false";
    if (tag === "[object Number]") {
      if (forceFloat) return pyFloat(item);
      return Number.isInteger(item) ? String(item) : pyFloat(item);
    }
    if (tag === "[object String]") return pyString(item);
    if (Array.isArray(item)) {
      if (item.length === 0) return "[]";
      if (indent === undefined)
        return "[" + item.map((entry: any) => render(entry, depth, forceFloat)).join(", ") + "]";
      const pad = " ".repeat(indent * (depth + 1));
      const closePad = " ".repeat(indent * depth);
      return (
        "[\n" + item.map((entry: any) => pad + render(entry, depth + 1, forceFloat)).join(",\n") + "\n" + closePad + "]"
      );
    }
    const entries = Object.entries(item);
    if (entries.length === 0) return "{}";
    if (indent === undefined) {
      return (
        "{" +
        entries
          .map(
            ([key, entry]) =>
              `${pyString(key)}: ${render(entry, depth, forceFloat || floatKeys.has(key) || floatSubtrees.has(key))}`,
          )
          .join(", ") +
        "}"
      );
    }
    const pad = " ".repeat(indent * (depth + 1));
    const closePad = " ".repeat(indent * depth);
    return (
      "{\n" +
      entries
        .map(
          ([key, entry]) =>
            pad +
            pyString(key) +
            ": " +
            render(entry, depth + 1, forceFloat || floatKeys.has(key) || floatSubtrees.has(key)),
        )
        .join(",\n") +
      "\n" +
      closePad +
      "}"
    );
  };
  return render(value, 0, false);
}

export function dateUTC(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function unameList(): string[] {
  return [osType(), hostname(), release(), kernelVersion(), machine()];
}

export function readLine(stream: Readable): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let data = "";
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };
    const onData = (chunk: Buffer | string) => {
      data += chunk.toString();
      const newline = data.indexOf("\n");
      if (newline !== -1) {
        cleanup();
        resolvePromise(data.slice(0, newline));
      }
    };
    const onEnd = () => {
      cleanup();
      if (data.length > 0) resolvePromise(data);
      else reject(new Error("EOF before gate line"));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

export async function waitExit(proc: ChildProcess, timeoutMs?: number): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolvePromise, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      proc.off("exit", onExit);
      proc.off("error", onError);
      if (timer) clearTimeout(timer);
    };
    const onExit = () => {
      cleanup();
      resolvePromise();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    proc.once("exit", onExit);
    proc.once("error", onError);
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        cleanup();
        reject(new Error("timeout"));
      }, timeoutMs);
    }
  });
}

function withTimeout(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    work.then(
      () => {
        clearTimeout(timer);
        resolvePromise();
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function communicate(proc: ChildProcess): Promise<void> {
  const streams: Readable[] = [];
  for (const stream of [proc.stdout, proc.stderr]) {
    if (stream && !stream.readableEnded && !stream.destroyed) {
      stream.resume();
      streams.push(stream);
    }
  }
  const drained = Promise.all(
    streams.map(
      (stream) =>
        new Promise<void>((resolvePromise) => {
          if (stream.readableEnded || stream.destroyed) {
            resolvePromise();
            return;
          }
          const done = () => {
            stream.off("end", done);
            stream.off("close", done);
            stream.off("error", done);
            resolvePromise();
          };
          stream.once("end", done);
          stream.once("close", done);
          stream.once("error", done);
        }),
    ),
  );
  proc.stdin?.on("error", () => {});
  try {
    proc.stdin?.end();
  } catch {
    // The child may already have closed its input.
  }
  try {
    await withTimeout(Promise.all([waitExit(proc), drained]), 5000);
  } catch {
    proc.kill("SIGKILL");
    await Promise.all([waitExit(proc), drained]);
  }
}

export function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

export function pollCode(proc: ChildProcess): number | null {
  if (proc.exitCode !== null) return proc.exitCode;
  if (proc.signalCode === null) return null;
  const signal = osConstants.signals[proc.signalCode];
  return signal === undefined ? null : -signal;
}

export function stopGate(gate: { pid: number } | null): void {
  if (gate === null) return;
  try {
    process.kill(gate.pid, "SIGTERM");
  } catch {
    // The process can exit between readiness and cleanup.
  }
}

async function readGateStdin(): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    let buffer = "";
    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      if (buffer.includes("\n")) {
        cleanup();
        resolvePromise();
      }
    };
    const onEnd = () => {
      cleanup();
      resolvePromise();
    };
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
  });
}

export function pyNumber(value: number | PyFloat): string {
  if (value instanceof PyFloat) return pyFloat(value.value);
  if (Number.isInteger(value)) return String(value);
  return pyFloat(value);
}

function pyDictRepr(value: Record<string, number | PyFloat>): string {
  return (
    "{" +
    Object.entries(value)
      .map(([key, entry]) => `'${key}': ${pyNumber(entry)}`)
      .join(", ") +
    "}"
  );
}

function median(values: number[]): number | PyFloat {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return new PyFloat((sorted[middle - 1] + sorted[middle]) / 2);
}

async function main(): Promise<void> {
  SEED = setting("BENCH_SEED", 20260930, 0, 2 ** 32 - 1);
  REPEATS = setting("BENCH_REPEATS", 3, 1, 20);
  IDLE_SECONDS = setting("BENCH_IDLE_SECONDS", 60, 1, 300);
  RATE = setting("BENCH_RATE", 50, 1, 1000);
  REQUESTS = setting("BENCH_REQUESTS", 500, 10, 100000);
  WARMUP = setting("BENCH_WARMUP_REQUESTS", 100, 0, 10000);
  const args = process.argv.slice(2);
  if (args[0] === "--gate") {
    const line = pyJsonDumps({ pid: process.pid, cgroup: readFileSync("/proc/self/cgroup", "utf8") });
    writeSync(1, line + "\n");
    await readGateStdin();
    if (args.length < 2) throw new Error("--gate requires an executable");
    const execve = process.execve;
    if (!execve) throw new Error("execve unavailable");
    execve(args[1], args.slice(1), process.env);
    return;
  }

  for (const binary of [NODE, WORKERD, join(ROOT, "sprout")]) {
    if (!existsSync(binary) || !statSync(binary).isFile()) {
      throw new SystemExit(`Missing runtime executable: ${binary}`);
    }
  }

  // SAFETY: corpus.json is the fixture's validated probe array.
  const corpus = JSON.parse(readFileSync(join(ROOT, "corpus.json"), "utf8")) as Probe[];
  const health = corpus[0];
  const order = corpus.find((probe) => probe.name === "small order");
  const upstreamProbe = corpus.find((probe) => probe.name === "upstream 50ms");
  if (!order || !upstreamProbe) throw new Error("Missing corpus probe");
  const protocol = {
    seed: SEED,
    repeats: REPEATS,
    idleSeconds: IDLE_SECONDS,
    offeredRate: RATE,
    requestsPerWorkload: REQUESTS,
    warmupRequests: WARMUP,
    connection: "fresh HTTP/1.1 per request",
    cpuQuota: "100%",
    memoryMax: "512M",
    appCpu: 0,
    generatorCpu: 1,
  };
  const report: any = {
    schema: 2,
    label: "Direct app, shared Linux host, fixed offered load",
    dateUTC: dateUTC(),
    machine: {
      uname: unameList(),
      cpu: readFileSync("/proc/cpuinfo", "utf8"),
      memory: readFileSync("/proc/meminfo", "utf8"),
      loadBefore: [...loadavg()],
    },
    protocol,
    payload: JSON.parse(readFileSync(join(ROOT, "payload.json"), "utf8")),
    tools: Object.fromEntries(
      [
        ["node", NODE],
        ["workerd", WORKERD],
      ].map(([name, path]) => [
        name,
        {
          version: version(path),
          sha256: sha256(path),
          executableBytes: statSync(path).size,
        },
      ]),
    ),
    artifacts: {
      nodeAppBytes: statSync(join(ROOT, "adapters/node.mjs")).size + statSync(join(ROOT, "fixtures/app.js")).size,
      workerdBundleBytes: statSync(join(ROOT, "worker.js")).size,
    },
    runs: [],
  };
  const logPath = join(ROOT, "runtime.log");
  const logFd = openSync(logPath, "w");
  const env: any = {
    ...process.env,
    BENCH_UPSTREAM: "http://127.0.0.1:18081",
    PORT: "18081",
    SB_EGRESS_ALLOW: "127.0.0.1",
  };
  await assertPortFree(18081);
  const upstream = spawn("taskset", ["-c", "1", NODE, join(ROOT, "adapters/upstream.mjs")], {
    env,
    stdio: ["ignore", logFd, logFd],
  });
  const floatKeys = new Set(["ms", "startupMs", "elapsedSeconds", "p50Ms", "p95Ms", "p99Ms"]);
  const floatSubtrees = new Set(["loadBefore", "loadAfter"]);
  try {
    let ready = false;
    for (let i = 0; i < 200; i++) {
      if ((await request(18081, { ...health, type: "" })).ok) {
        ready = true;
        break;
      }
      await Bun.sleep(10);
    }
    if (!ready) throw new Error("Controlled upstream failed readiness");
    const rng = new PythonRandom(SEED);
    for (let repeat = 0; repeat < REPEATS; repeat++) {
      const names = ["node", "workerd", "sproutboat"];
      rng.shuffle(names);
      for (const name of names) {
        const appport = await freePort();
        env.PORT = String(appport);
        env.SB_DATA_DIR = join(ROOT, "data");
        let gate: any = null;
        let command: string[];
        if (name === "node") {
          command = [NODE, join(ROOT, "adapters/node.mjs")];
        } else if (name === "sproutboat") {
          command = [join(ROOT, "sprout")];
        } else {
          const config = join(ROOT, "workerd.capnp");
          writeFileSync(
            config,
            `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [(name = "main", worker = (modules = [(name = "worker.js", esModule = embed "worker.js")], compatibilityDate = "2026-09-01", bindings = [(name = "BENCH_UPSTREAM", text = "http://127.0.0.1:18081")])), (name = "internet", network = (allow = ["127.0.0.1/32"]))], sockets = [(name = "http", address = "127.0.0.1:${appport}", http = (), service = "main")]);`,
          );
          command = [WORKERD, "serve", config];
        }
        const proc = spawn(
          "systemd-run",
          [
            "--user",
            "--scope",
            "--quiet",
            "-p",
            "MemoryMax=512M",
            "-p",
            "CPUQuota=100%",
            "taskset",
            "-c",
            "0",
            process.execPath,
            join(ROOT, "measure.ts"),
            "--gate",
            ...command,
          ],
          { env, stdio: ["pipe", "pipe", logFd] },
        );
        let row: any;
        let currentPid = 0;
        let currentCgroup = "";
        try {
          gate = JSON.parse(await readLine(proc.stdout!));
          currentPid = gate.pid;
          currentCgroup = gate.cgroup.trim().split(":")[gate.cgroup.trim().split(":").length - 1];
          const start = performance.now();
          proc.stdin!.write("\n");
          let readyApp = false;
          for (let i = 0; i < 1000; i++) {
            if ((await request(appport, health)).ok) {
              readyApp = true;
              break;
            }
            if (hasExited(proc)) throw new Error(`${name} exited during startup`);
            await Bun.sleep(1);
          }
          if (!readyApp) throw new Error("Readiness timeout");
          row = {
            runtime: name,
            repeat,
            startupMs: performance.now() - start,
            gate,
            correctness: [],
          };
          for (const probe of corpus) {
            row.correctness.push({ name: probe.name, ...(await request(appport, probe)) });
          }
          report.runs.push(row);
          if (!row.correctness.every((probe: { ok: boolean }) => probe.ok))
            throw new Error(`${name} failed correctness`);
          row.idleSamples = [];
          for (let i = 0; i < IDLE_SECONDS; i++) {
            await Bun.sleep(1000);
            row.idleSamples.push(memory(currentPid));
          }
          const samplesWithKeys = row.idleSamples.map((sample: Record<string, number>, index: number) => {
            for (const key of ["PssKiB", "RssKiB"]) {
              if (!Object.prototype.hasOwnProperty.call(sample, key)) throw new Error(`'${key}' at sample ${index}`);
            }
            return sample;
          });
          row.idleMemory = {
            PssKiB: median(samplesWithKeys.map((sample: Record<string, number>) => sample.PssKiB)),
            RssKiB: median(samplesWithKeys.map((sample: Record<string, number>) => sample.RssKiB)),
          };
          row.workloads = [
            await load(appport, order, undefined, currentPid, currentCgroup),
            await load(appport, order, upstreamProbe, currentPid, currentCgroup),
          ];
          const cgroupPath = join("/sys/fs/cgroup", currentCgroup.replace(/^\/+/, ""));
          row.cgroup = Object.fromEntries(
            ["memory.current", "memory.peak", "memory.max", "cpu.stat", "cpu.max"]
              .filter((field) => existsSync(join(cgroupPath, field)))
              .map((field) => [field, readFileSync(join(cgroupPath, field), "utf8")]),
          );
          if (
            row.workloads.some(
              (work: { generatorDropped: number; correct: number; scheduled: number }) =>
                work.generatorDropped || work.correct !== work.scheduled,
            )
          ) {
            throw new Error("Load failed arrival or response validation");
          }
          console.log(name, repeat, "passed", pyDictRepr(row.idleMemory));
        } catch (error) {
          if (row && row.runtime === name && row.repeat === repeat) row.error = errorMessage(error);
          throw error;
        } finally {
          writeFileSync(join(ROOT, "results.json"), pyJsonDumps(report, { indent: 2, floatKeys, floatSubtrees }));
          stopGate(gate);
          await communicate(proc);
        }
      }
    }
  } finally {
    upstream.kill("SIGTERM");
    try {
      await waitExit(upstream, 5000);
    } catch {
      upstream.kill("SIGKILL");
      await waitExit(upstream);
    }
    report.machine.loadAfter = [...loadavg()];
    writeFileSync(join(ROOT, "results.json"), pyJsonDumps(report, { indent: 2, floatKeys, floatSubtrees }));
    closeSync(logFd);
  }
}

export class PythonRandom {
  private readonly state = new Uint32Array(624);
  private index = 624;

  constructor(seed: number) {
    const key: number[] = [];
    let remaining = seed < 0 ? -seed : seed;
    while (remaining > 0) {
      key.push(remaining >>> 0);
      remaining = Math.floor(remaining / 4294967296);
    }
    if (key.length === 0) key.push(0);
    this.initByArray(key);
  }

  private initGenrand(seed: number): void {
    this.state[0] = seed >>> 0;
    for (let i = 1; i < 624; i++) {
      const previous = this.state[i - 1];
      const high = Math.imul(previous ^ (previous >>> 30), 1812433253);
      this.state[i] = (high + i) >>> 0;
    }
    this.index = 624;
  }

  private initByArray(key: number[]): void {
    this.initGenrand(19650218);
    let i = 1;
    let j = 0;
    let k = Math.max(624, key.length);
    for (; k > 0; k--) {
      const previous = this.state[i - 1];
      const mixed = Math.imul(previous ^ (previous >>> 30), 1664525);
      this.state[i] = ((this.state[i] ^ mixed) + key[j] + j) >>> 0;
      i++;
      j++;
      if (i >= 624) {
        this.state[0] = this.state[623];
        i = 1;
      }
      if (j >= key.length) j = 0;
    }
    for (k = 623; k > 0; k--) {
      const previous = this.state[i - 1];
      const mixed = Math.imul(previous ^ (previous >>> 30), 1566083941);
      this.state[i] = (this.state[i] ^ mixed) - i;
      this.state[i] >>>= 0;
      i++;
      if (i >= 624) {
        this.state[0] = this.state[623];
        i = 1;
      }
    }
    this.state[0] = 0x80000000;
    this.index = 624;
  }

  private uint32(): number {
    if (this.index >= 624) {
      for (let i = 0; i < 624; i++) {
        const next = this.state[(i + 1) % 624];
        const twisted = this.state[(i + 397) % 624] ^ (((this.state[i] & 0x80000000) | (next & 0x7fffffff)) >>> 1);
        this.state[i] = (twisted ^ (next & 1 ? 0x9908b0df : 0)) >>> 0;
      }
      this.index = 0;
    }
    let value = this.state[this.index++];
    value ^= value >>> 11;
    value ^= (value << 7) & 0x9d2c5680;
    value ^= (value << 15) & 0xefc60000;
    value ^= value >>> 18;
    return value >>> 0;
  }

  private getrandbits(bits: number): number {
    if (bits <= 32) return this.uint32() >>> (32 - bits);
    let result = 0;
    for (let produced = 0; produced < bits; produced += 32) {
      result = result * 4294967296 + this.uint32();
    }
    return result % 2 ** bits;
  }

  private randbelow(bound: number): number {
    const bits = bound.toString(2).length;
    let value = this.getrandbits(bits);
    while (value >= bound) value = this.getrandbits(bits);
    return value;
  }

  shuffle<T>(items: T[]): void {
    for (let i = items.length - 1; i > 0; i--) {
      const j = this.randbelow(i + 1);
      [items[i], items[j]] = [items[j], items[i]];
    }
  }
}

class SystemExit extends Error {}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    if (error instanceof SystemExit) {
      process.stderr.write(error.message + "\n");
      process.exit(1);
    }
    throw error;
  }
}
