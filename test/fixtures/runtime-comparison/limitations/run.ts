#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { loadavg } from "node:os";
import { join } from "node:path";
import {
  ROOT,
  TOOLS,
  assertPortFree,
  communicate,
  dateUTC,
  errorMessage,
  hasExited,
  pollCode,
  pyJsonDumps,
  readLine,
  request,
  stopGate,
  unameList,
  valueTag,
  waitExit,
} from "../linux/measure";

type Case = {
  name: string;
  group: string;
  expected: unknown;
  body?: string;
  status?: number;
  async?: boolean;
};

function jsonEqual(left: any, right: any): boolean {
  if (left === right) return true;
  const leftTag = valueTag(left);
  const rightTag = valueTag(right);
  if (leftTag === "[object Boolean]" && rightTag === "[object Number]") return (left ? 1 : 0) === right;
  if (leftTag === "[object Number]" && rightTag === "[object Boolean]") return left === (right ? 1 : 0);
  if (leftTag === "[object Number]" && rightTag === "[object Number]") return left === right;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((entry: any, index: number) => jsonEqual(entry, right[index]));
  }
  if (leftTag === "[object Object]" && rightTag === "[object Object]") {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(right, key) && jsonEqual(left[key], right[key]),
    );
  }
  return false;
}

function rawRequest(
  port: number,
  method: string,
  path: string,
  body: Buffer | null,
): Promise<{ status: number; contentType: string; raw: Buffer }> {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const fail = (error: any) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const headers: any = { "content-type": "application/json" };
    if (body !== null) headers["content-length"] = body.length;
    try {
      const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (response) => {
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
          const contentType = header === undefined ? "" : Array.isArray(header) ? header.join(", ") : header;
          resolvePromise({
            status: response.statusCode ?? 0,
            contentType,
            raw: Buffer.concat(chunks),
          });
        });
        response.on("error", fail);
      });
      req.setTimeout(2000, () => req.destroy(new Error("timed out")));
      req.on("error", fail);
      req.end(body ?? undefined);
    } catch (error) {
      fail(error);
    }
  });
}

async function probe(caseEntry: Case): Promise<any> {
  const start = performance.now();
  let raw: Buffer | undefined;
  try {
    const body = caseEntry.body;
    const path = "/" + caseEntry.name + "?q=caff%C3%A8%20%F0%9F%9A%A4";
    const response = await rawRequest(
      18082,
      body !== undefined ? "POST" : "GET",
      path,
      body !== undefined ? Buffer.from(body, "utf8") : null,
    );
    raw = response.raw;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    const value: unknown = response.contentType.startsWith("application/json") ? JSON.parse(text) : text;
    return {
      ok: response.status === (caseEntry.status ?? 200) && jsonEqual(value, caseEntry.expected),
      status: response.status,
      actual: value,
      rawHex: raw.subarray(0, 200).toString("hex"),
      ms: performance.now() - start,
    };
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error),
      rawHex: raw !== undefined ? raw.subarray(0, 200).toString("hex") : null,
      ms: performance.now() - start,
    };
  }
}

async function main(): Promise<void> {
  const cases: Case[] = JSON.parse(readFileSync(join(ROOT, "cases.json"), "utf8"));
  const manifest: any = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8"));
  const report: any = {
    manifest,
    dateUTC: dateUTC(),
    machine: {
      uname: unameList(),
      memory: readFileSync("/proc/meminfo", "utf8"),
      loadBefore: [...loadavg()],
    },
    requestDeadlineSeconds: 2,
    repetitionsPerProbe: 3,
    runs: [],
  };
  const logFd = openSync(join(ROOT, "runtime.log"), "w");
  const env: any = { ...process.env, PORT: "18081" };
  await assertPortFree(18081);
  await assertPortFree(18082);
  const upstream = spawn("taskset", ["-c", "1", join(TOOLS, "node"), join(ROOT, "upstream.mjs")], {
    env,
    stdio: ["ignore", logFd, logFd],
  });
  const floatKeys = new Set(["ms"]);
  const floatSubtrees = new Set(["loadBefore", "loadAfter"]);
  try {
    let ready = false;
    for (let i = 0; i < 200; i++) {
      if ((await request(18081, { name: "health", path: "/health", status: 200, expected: "ok", type: "" })).ok) {
        ready = true;
        break;
      }
      await Bun.sleep(10);
    }
    if (!ready) throw new Error("Upstream readiness failed");
    for (const version of manifest.versions) {
      for (const attempt of version.attempts) {
        for (const caseEntry of cases) {
          if (Boolean(caseEntry.async) !== attempt.name.endsWith("-async")) continue;
          if ("probe" in attempt && attempt.probe !== undefined && attempt.probe !== caseEntry.name) continue;
          for (let repetition = 0; repetition < 3; repetition++) {
            const row: any = {
              version: version.name,
              binary: attempt.name,
              compileCode: attempt.code,
              probeName: caseEntry.name,
              repetition,
              probes: [],
            };
            report.runs.push(row);
            if (attempt.code !== 0) continue;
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
                join(ROOT, attempt.name),
              ],
              { env, stdio: ["pipe", "pipe", logFd] },
            );
            let gate: any = null;
            try {
              gate = JSON.parse(await readLine(proc.stdout!));
              row.gate = gate;
              proc.stdin!.write("\n");
              let readyApp = false;
              for (let i = 0; i < 1000; i++) {
                if (
                  (
                    await request(18082, {
                      name: "health",
                      path: "/health",
                      status: 200,
                      expected: "ok",
                      type: "",
                    })
                  ).ok
                ) {
                  readyApp = true;
                  break;
                }
                if (hasExited(proc)) throw new Error("Process exited before ready");
                await Bun.sleep(1);
              }
              if (!readyApp) throw new Error("Readiness timeout");
              const samples = [await probe(caseEntry)];
              const recovery = await request(18082, {
                name: "health",
                path: "/health",
                status: 200,
                expected: "ok",
                type: "",
              });
              row.probes.push({
                name: caseEntry.name,
                group: caseEntry.group,
                expected: caseEntry.expected,
                samples,
                healthAfter: recovery,
              });
              row.candidateExitCode = pollCode(proc);
              const correct = samples.reduce((total, sample) => total + (sample.ok ? 1 : 0), 0);
              console.log(version.name, caseEntry.name, repetition, correct, "/1");
              writeFileSync(join(ROOT, "results.json"), pyJsonDumps(report, { indent: 2, floatKeys, floatSubtrees }));
              const cgroup = gate.cgroup.trim().split(":")[gate.cgroup.trim().split(":").length - 1];
              const base = join("/sys/fs/cgroup", cgroup.replace(/^\/+/, ""));
              row.cgroup = {};
              for (const field of ["memory.peak", "cpu.stat", "memory.events"]) {
                if (existsSync(join(base, field))) row.cgroup[field] = readFileSync(join(base, field), "utf8");
              }
            } catch (error) {
              row.failure = errorMessage(error);
            } finally {
              stopGate(gate);
              await communicate(proc);
            }
          }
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
    closeSync(logFd);
    report.machine.loadAfter = [...loadavg()];
    writeFileSync(join(ROOT, "results.json"), pyJsonDumps(report, { indent: 2, floatKeys, floatSubtrees }));
  }
}

if (import.meta.main) await main();
