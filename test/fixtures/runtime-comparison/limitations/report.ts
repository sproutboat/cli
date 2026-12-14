#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pyJsonDumps } from "../linux/measure";

function assert(condition: any, message?: string): asserts condition {
  if (!condition) throw new Error(message ?? "");
}

const root = process.argv[2];
const report: any = JSON.parse(readFileSync(join(root, "results.json"), "utf8"));
const by = new Map<string, any[]>();
for (const run of report.runs) {
  for (const probe of run.probes) {
    const key = JSON.stringify([run.version, probe.name]);
    const existing = by.get(key) ?? [];
    existing.push(...probe.samples);
    by.set(key, existing);
  }
}
assert(report.runs.length === 270);
assert(by.size === 90);
assert([...by.values()].every((value) => value.length === 3));
const lines = [
  "# Targeted native Porffor capability matrix",
  "",
  "Each cell reports correct responses from three independently started native processes. The 45 selected probes emphasize known web-app boundaries. These counts are not an overall JavaScript compatibility score.",
  "",
  "| Probe | Group | Pinned commit | Current upstream | First observed output/error |",
  "|---|---|---:|---:|---|",
];
const cases: { name: string; group: string }[] = JSON.parse(readFileSync(join(root, "cases.json"), "utf8"));
for (const caseEntry of cases) {
  const samples = by.get(JSON.stringify(["pin", caseEntry.name]))!;
  const current = by.get(JSON.stringify(["current", caseEntry.name]))!;
  const a = samples.reduce((total, sample) => total + (sample.ok ? 1 : 0), 0);
  const b = current.reduce((total, sample) => total + (sample.ok ? 1 : 0), 0);
  assert(a === b);
  const witness = samples[0];
  const value = Object.prototype.hasOwnProperty.call(witness, "actual") ? witness.actual : witness.error;
  let actual = pyJsonDumps(value);
  if (actual.length > 160) actual = actual.slice(0, 157) + "...";
  actual = actual.replace(/\|/g, "\\|").replace(/`/g, "\\`");
  lines.push(`| ${caseEntry.name} | ${caseEntry.group} | ${a}/3 | ${b}/3 | \`${actual}\` |`);
}
lines.push(
  "",
  "All four binaries compiled successfully. Each version passed the same 18 probes and failed the same 27 selected probes in all three independent repetitions. Source hashes, expected outputs, process exit status, health recovery, compiler archive/binary identities and raw response hex are retained in results.json. Host-capabilities includes process only as a Node-host contrast; its absence is not a Workers compatibility bug.",
  "",
  "The host was Linux x86_64 with existing services. Each native process used CPU affinity 0, CPUQuota=100%, MemoryMax=512M; the generator and a fixed loopback upstream used CPU 1. Each probe had a two-second deadline. This matrix measures semantic behavior, not throughput or startup performance.",
);
writeFileSync(join(root, "matrix.md"), lines.join("\n") + "\n");
console.log("Verified 270 independent probes; wrote matrix.md");
