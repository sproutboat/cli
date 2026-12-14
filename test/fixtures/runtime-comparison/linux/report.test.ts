#!/usr/bin/env bun
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ValueError, summarize } from "./report";

function trial(name: string, repeat: number) {
  const workload = (kind: string) => ({
    name: kind,
    generatorDropped: 0,
    correct: 10,
    scheduled: 10,
    p95Ms: 2.5,
    cpuUsec: 1000,
  });
  return {
    runtime: name,
    repeat,
    startupMs: 3.5,
    correctness: [{ ok: true }],
    idleMemory: { PssKiB: 1024 },
    workloads: [workload("order"), workload("mixed")],
  };
}

describe("ReportGate", () => {
  let directory = "";
  let source = "";
  let data: any;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "report-gate-"));
    source = join(directory, "results.json");
    data = {
      schema: 2,
      dateUTC: "2026-09-30T00:00:00Z",
      protocol: { repeats: 2, offeredRate: 50 },
      payload: { cliTag: "v0.12.0", cliCommit: "abc", binaryBytes: 30 },
      tools: { node: { executableBytes: 100 }, workerd: { executableBytes: 200 } },
      artifacts: { nodeAppBytes: 10, workerdBundleBytes: 20 },
      runs: Array.from({ length: 2 }, (_, repeat) =>
        ["node", "workerd", "sproutboat"].map((name) => trial(name, repeat)),
      ).flat(),
    };
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const runSummarize = () => {
    writeFileSync(source, JSON.stringify(data));
    return summarize(source);
  };

  function expectValueError(pattern: RegExp) {
    let thrown: unknown;
    try {
      runSummarize();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ValueError);
    if (thrown instanceof Error) expect(thrown.message).toMatch(pattern);
  }

  test("complete run has attributed metrics", () => {
    const summary = runSummarize();
    expect(summary.rows.node.correctTraffic).toBe(40);
    expect(summary.rows.workerd.runtimeExecutableBytes).toBe(200);
    expect(summary.rows.sproutboat.runtimeExecutableBytes).toBeNull();
  });

  test("missing repeat is rejected", () => {
    data.runs.pop();
    expectValueError(/Incomplete run/);
  });

  test("bad response is rejected", () => {
    data.runs[0].workloads[0].correct = 9;
    expectValueError(/Load validation failed/);
  });

  test("dropped arrival is rejected", () => {
    data.runs[0].workloads[0].generatorDropped = 1;
    expectValueError(/Load validation failed/);
  });

  test("failed corpus is rejected", () => {
    data.runs[0].correctness[0].ok = false;
    expectValueError(/Correctness gate failed/);
  });
});
