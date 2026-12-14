#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { loadavg } from "node:os";
import { join } from "node:path";
import {
  ROOT,
  NODE,
  assertPortFree,
  communicate,
  dateUTC,
  errorMessage,
  hasExited,
  memory,
  pyJsonDumps,
  readLine,
  request,
  stopGate,
  unameList,
  waitExit,
  type Probe,
  type RequestResult,
} from "./measure";

function rawRequest(port: number, probe: Probe): Promise<{ status: number; type: string | null; body: Buffer }> {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const fail = (error: any) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const headers: any = { "content-type": "application/json" };
    if ("signature" in probe && probe.signature !== undefined) headers["x-signature"] = probe.signature;
    const body = Buffer.from(probe.body ?? "", "utf8");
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
            fail(new Error("IncompleteRead"));
          });
          response.on("end", () => {
            if (settled) return;
            if (aborted || !response.complete) {
              fail(new Error("IncompleteRead"));
              return;
            }
            settled = true;
            const header = response.headers["content-type"];
            const type = header === undefined ? null : Array.isArray(header) ? header.join(", ") : header;
            resolvePromise({
              status: response.statusCode ?? 0,
              type,
              body: Buffer.concat(chunks),
            });
          });
          response.on("error", fail);
        },
      );
      req.setTimeout(5000, () => req.destroy(new Error("timed out")));
      req.on("error", fail);
      req.end(body);
    } catch (error) {
      fail(error);
    }
  });
}

async function probe(port: number, p: Probe): Promise<RequestResult & { diagnostic?: any }> {
  const result: RequestResult & { diagnostic?: any } = await request(port, p);
  if (!result.ok) {
    try {
      const response = await rawRequest(port, p);
      result.diagnostic = {
        status: response.status,
        type: response.type,
        bodyPreview: new TextDecoder("utf-8", { ignoreBOM: true }).decode(response.body.subarray(0, 300)),
        bodyBytes: response.body.length,
        bodySha256: createHash("sha256").update(response.body).digest("hex"),
      };
    } catch (error) {
      result.diagnostic = { error: errorMessage(error) };
    }
  }
  return result;
}

async function main(): Promise<void> {
  // SAFETY: corpus.json is the fixture's validated probe array.
  const corpus = JSON.parse(readFileSync(join(ROOT, "corpus.json"), "utf8")) as Probe[];
  const health = corpus[0];
  const order = corpus.find((entry) => entry.name === "small order");
  if (!order) throw new Error("Missing small order probe");
  const report: any = {
    label: "Plain pinned Porffor shared-host diagnostic, not a complete app comparison",
    dateUTC: dateUTC(),
    plain: JSON.parse(readFileSync(join(ROOT, "plain-manifest.json"), "utf8")),
    machine: { uname: unameList(), loadBefore: [...loadavg()] },
    runs: [],
  };
  const logFd = openSync(join(ROOT, "plain-runtime.log"), "w");
  const env: any = { ...process.env, PORT: "18081" };
  await assertPortFree(18081);
  await assertPortFree(18082);
  const upstream = spawn("taskset", ["-c", "1", NODE, join(ROOT, "adapters/upstream.mjs")], {
    env,
    stdio: ["ignore", logFd, logFd],
  });
  const floatKeys = new Set(["ms", "startupMs", "p95Ms"]);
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
    if (!ready) throw new Error("Upstream readiness failed");
    const variants: [string, number][] = [
      ["full", 0],
      ["subset", 0],
      ["subset", 1],
      ["subset", 2],
    ];
    for (const [variant, repeat] of variants) {
      const cmd = [join(ROOT, "porffor-" + variant)];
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
          ...cmd,
        ],
        { env, stdio: ["pipe", "pipe", logFd] },
      );
      let gate: any = null;
      const row: any = { runtime: "plain-porffor-" + variant, repeat };
      report.runs.push(row);
      try {
        gate = JSON.parse(await readLine(proc.stdout!));
        row.gate = gate;
        const start = performance.now();
        proc.stdin!.write("\n");
        let readyApp = false;
        for (let i = 0; i < 1000; i++) {
          if ((await request(18082, health)).ok) {
            readyApp = true;
            break;
          }
          if (hasExited(proc)) throw new Error("Process exited before ready");
          await Bun.sleep(1);
        }
        if (!readyApp) throw new Error("Readiness timeout");
        row.startupMs = performance.now() - start;
        row.correctness = [];
        for (const p of corpus) {
          row.correctness.push({ name: p.name, ...(await probe(18082, p)) });
          if (hasExited(proc)) {
            row.processExitedDuringCorrectness = true;
            break;
          }
        }
        await Bun.sleep(1000);
        row.idleMemory = memory(gate.pid);
        if (!(await request(18082, order)).ok) {
          row.traffic = "ineligible: small order failed";
          continue;
        }
        for (let i = 0; i < 100; i++) {
          await request(18082, order);
          await Bun.sleep(20);
        }
        const droppedCheck = { dropped: 0 };
        const mem: Record<string, number>[] = [];
        const startWork = performance.now();
        const pending: Promise<RequestResult>[] = [];
        const waiters: (() => void)[] = [];
        let active = 0;
        const runLimited = async (candidate: Probe): Promise<RequestResult> => {
          while (active >= 32) await new Promise<void>((resolvePromise) => waiters.push(resolvePromise));
          active++;
          try {
            return await request(18082, candidate);
          } finally {
            active--;
            const next = waiters.shift();
            if (next) next();
          }
        };
        for (let i = 0; i < 500; i++) {
          const due = startWork + i * 20;
          await Bun.sleep(Math.max(0, due - performance.now()));
          if (performance.now() - due > 100) {
            droppedCheck.dropped++;
            continue;
          }
          pending.push(runLimited(order));
          if (i % 50 === 0) mem.push(memory(gate.pid));
        }
        const samples: RequestResult[] = [];
        for (const result of await Promise.all(pending)) samples.push(result);
        const lat = samples.map((sample) => sample.ms).sort((a, b) => a - b);
        if (lat.length === 0) throw new Error("list index out of range");
        row.workload = {
          name: "order",
          attempted: 500,
          correct: samples.reduce((total, sample) => total + (sample.ok ? 1 : 0), 0),
          generatorDropped: droppedCheck.dropped,
          rate: 50,
          seconds: 10,
          samples,
          memorySamples: mem,
          p95Ms: lat[Math.floor(0.95 * (lat.length - 1))],
        };
        const cgroup = gate.cgroup.trim().split(":")[gate.cgroup.trim().split(":").length - 1];
        const base = join("/sys/fs/cgroup", cgroup.replace(/^\/+/, ""));
        row.cgroup = {};
        for (const field of ["memory.current", "memory.peak", "memory.max", "cpu.stat", "cpu.max"]) {
          try {
            row.cgroup[field] = readFileSync(join(base, field), "utf8");
          } catch {
            // Missing cgroup accounting fields are omitted like the previous exists() check.
          }
        }
      } catch (error) {
        row.failure = errorMessage(error);
      } finally {
        stopGate(gate);
        await communicate(proc);
        const checks = (row.correctness ?? []).reduce((total: number, p: { ok: boolean }) => total + (p.ok ? 1 : 0), 0);
        const traffic = row.workload?.correct;
        console.log(
          row.runtime,
          repeat,
          "checks",
          checks,
          "traffic",
          traffic === undefined ? "None" : String(traffic),
          row.failure ?? "",
        );
        writeFileSync(join(ROOT, "plain-results.json"), pyJsonDumps(report, { indent: 2, floatKeys, floatSubtrees }));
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
    closeSync(logFd);
    report.machine.loadAfter = [...loadavg()];
    writeFileSync(join(ROOT, "plain-results.json"), pyJsonDumps(report, { indent: 2, floatKeys, floatSubtrees }));
  }
}

if (import.meta.main) await main();
