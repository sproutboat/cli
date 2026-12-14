#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { pyFloat, pyJsonDumps } from "./measure";

export class ValueError extends Error {}

class SystemExitError extends Error {}

export function median(values: Iterable<number>): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) throw new ValueError("no median for empty data");
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

const floatBits = new DataView(new ArrayBuffer(8));

function round2(value: number): number {
  if (!Number.isFinite(value) || value === 0) return value;
  floatBits.setFloat64(0, value, false);
  const high = floatBits.getUint32(0, false);
  const low = floatBits.getUint32(4, false);
  const negative = high >>> 31 === 1;
  const exponentBits = (high >>> 20) & 0x7ff;
  const fraction = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  const mantissa = exponentBits === 0 ? fraction : (1n << 52n) | fraction;
  const exponent = exponentBits === 0 ? -1074 : exponentBits - 1023 - 52;
  const numerator = mantissa * 100n;
  let rounded: bigint;
  if (exponent >= 0) {
    rounded = numerator << BigInt(exponent);
  } else {
    const denominator = 1n << BigInt(-exponent);
    const quotient = numerator / denominator;
    const remainder = numerator % denominator;
    const twice = remainder * 2n;
    rounded = twice > denominator || (twice === denominator && (quotient & 1n) === 1n) ? quotient + 1n : quotient;
  }
  if (negative) rounded = -rounded;
  if (rounded === 0n) return negative ? -0 : 0;
  return Number(rounded) / 100;
}

function medianRounded(values: Iterable<number>): number {
  return round2(median(values));
}

export type Summary = {
  schema: number;
  cliTag: string;
  cliCommit: string;
  dateUTC: string;
  sourceResultsSha256: string;
  protocol: any;
  tools: any;
  rows: any;
};

export function summarize(source: string | URL): Summary {
  const file = source instanceof URL ? fileURLToPath(source) : source;
  const raw = readFileSync(file);
  const report: any = JSON.parse(raw.toString("utf8"));
  if (report.schema !== 2) throw new ValueError("Expected tagged comparison schema 2");
  const protocol = report.protocol;
  const repeats = protocol.repeats;
  const names = ["node", "workerd", "sproutboat"] as const;
  const runs = report.runs;
  if (runs.length !== repeats * names.length) throw new ValueError("Incomplete run: a candidate or repeat is missing");
  const rows: any = {};
  for (const name of names) {
    const selected = runs.filter((row: any) => row.runtime === name);
    const expectedRepeats = Array.from({ length: repeats }, (_: any, index: any) => index);
    if (
      selected.length !== repeats ||
      JSON.stringify(selected.map((row: any) => row.repeat).sort((a: any, b: any) => a - b)) !==
        JSON.stringify(expectedRepeats)
    ) {
      throw new ValueError(`Incomplete repeats for ${name}`);
    }
    for (const row of selected) {
      if (row.error || !row.correctness.every((probe: any) => probe.ok)) {
        throw new ValueError(`Correctness gate failed for ${name}, round ${row.repeat}`);
      }
      const workloadNames = new Set(row.workloads.map((work: any) => work.name));
      if (workloadNames.size !== 2 || !workloadNames.has("order") || !workloadNames.has("mixed")) {
        throw new ValueError(`Missing workload for ${name}, round ${row.repeat}`);
      }
      for (const work of row.workloads) {
        if (work.generatorDropped || work.correct !== work.scheduled) {
          throw new ValueError(`Load validation failed for ${name}, round ${row.repeat}`);
        }
      }
      if (!Object.prototype.hasOwnProperty.call(row.idleMemory, "PssKiB")) {
        throw new ValueError(`Missing idle PSS for ${name}, round ${row.repeat}`);
      }
    }
    const allWorkloads = selected.flatMap((row: any) => row.workloads);
    const orders = allWorkloads.filter((work: any) => work.name === "order");
    const mixed = allWorkloads.filter((work: any) => work.name === "mixed");
    rows[name] = {
      checks: `${selected[0].correctness.length}/${selected[0].correctness.length}`,
      startupMs: medianRounded(selected.map((row: any) => row.startupMs)),
      idlePssMiB: medianRounded(selected.map((row: any) => row.idleMemory.PssKiB / 1024)),
      orderP95Ms: medianRounded(orders.map((work: any) => work.p95Ms)),
      mixedP95Ms: medianRounded(mixed.map((work: any) => work.p95Ms)),
      orderCpuMsPer1000: medianRounded(orders.map((work: any) => work.cpuUsec / work.correct)),
      correctTraffic: allWorkloads.reduce((total: any, work: any) => total + work.correct, 0),
      scheduledTraffic: allWorkloads.reduce((total: any, work: any) => total + work.scheduled, 0),
    };
  }
  const artifact = report.artifacts;
  const tools = report.tools;
  const payload = report.payload;
  Object.assign(rows.node, {
    runtimeExecutableBytes: tools.node.executableBytes,
    appArtifactBytes: artifact.nodeAppBytes,
  });
  Object.assign(rows.workerd, {
    runtimeExecutableBytes: tools.workerd.executableBytes,
    appArtifactBytes: artifact.workerdBundleBytes,
  });
  Object.assign(rows.sproutboat, {
    runtimeExecutableBytes: null,
    appArtifactBytes: payload.binaryBytes,
  });
  return {
    schema: 1,
    cliTag: payload.cliTag,
    cliCommit: payload.cliCommit,
    dateUTC: report.dateUTC,
    sourceResultsSha256: createHash("sha256").update(raw).digest("hex"),
    protocol,
    tools,
    rows,
  };
}

const floatRowKeys = new Set(["startupMs", "idlePssMiB", "orderP95Ms", "mixedP95Ms", "orderCpuMsPer1000"]);

export function markdown(summary: Summary): string {
  const rows = summary.rows;
  const protocol = summary.protocol;
  const lines = [
    `# Direct app comparison: Sproutboat ${summary.cliTag}`,
    "",
    `Run: ${summary.dateUTC}. Same validated Worker-style fixture on one Linux host, ` +
      `${protocol.repeats} randomized rounds, ${protocol.offeredRate} offered requests/s. ` +
      "This fixed-rate run does not measure maximum throughput or hosted Cloudflare Workers.",
    "",
    "| Measure | Node | workerd | Sproutboat |",
    "| --- | ---: | ---: | ---: |",
  ];
  const formatValue = (key: string, value: any): string =>
    floatRowKeys.has(key) && Object.prototype.toString.call(value) === "[object Number]"
      ? pyFloat(value)
      : String(value);
  const add = (label: string, key: string, suffix = "") => {
    lines.push(
      "| " +
        label +
        " | " +
        ["node", "workerd", "sproutboat"].map((name) => formatValue(key, rows[name][key]) + suffix).join(" | ") +
        " |",
    );
  };
  add("Correct probes per round", "checks");
  add("App artifact", "appArtifactBytes", " bytes");
  lines.push(
    "| Runtime executable | " +
      ["node", "workerd", "sproutboat"]
        .map((name) =>
          rows[name].runtimeExecutableBytes === null
            ? "included in app artifact"
            : `${rows[name].runtimeExecutableBytes} bytes`,
        )
        .join(" | ") +
      " |",
  );
  add("Initialized idle PSS", "idlePssMiB", " MiB");
  add("Exec to first correct response", "startupMs", " ms");
  add("Order p95 at fixed load", "orderP95Ms", " ms");
  add("Mixed p95 at fixed load", "mixedP95Ms", " ms");
  add("Order CPU per 1,000 correct responses", "orderCpuMsPer1000", " ms");
  add("Correct measured responses", "correctTraffic");
  lines.push(
    "",
    "App artifact sizes count the Node source plus shared logic, the workerd bundle, and the Sproutboat standalone binary. Node and workerd also require their separately listed runtime executables and possibly shared system libraries. These sizes are an inventory, not equivalent compressed deployment packages.",
    "",
    "Idle PSS is the median of one sample per second after correctness checks. Startup includes the test gate and one verified HTTP response. The order workload sends valid roughly 1 KiB JSON; mixed traffic sends 90% orders and 10% requests to a local upstream delayed by 50 ms. Every measured response is checked. The generator and upstream share this host on another CPU, and other services remain running.",
    "",
    "This is a direct-app fixed-rate comparison. It does not establish saturation, many-app density, public-platform overhead, or a universal latency ranking. Raw samples, cgroup accounting, source hashes, executable hashes, versions and machine details are in the JSON artifact.",
    "",
    `Raw results SHA-256: \`${summary.sourceResultsSha256}\`.`,
    "",
  );
  return lines.join("\n");
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function gzipDeterministic(data: Buffer): Buffer {
  const header = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xff]);
  const deflated = deflateRawSync(data, { level: 9 });
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(data), 0);
  trailer.writeUInt32LE(data.length >>> 0, 4);
  return Buffer.concat([header, deflated, trailer]);
}

function main(): void {
  const args = process.argv.slice(2);
  if (!(args.length === 1 || (args.length === 3 && args[1] === "--export"))) {
    throw new SystemExitError("usage: report.ts results.json [--export directory]");
  }
  const source = resolve(args[0]);
  const summary = summarize(source);
  const rendered = markdown(summary);
  const summaryJson = pyJsonDumps(summary, { indent: 2, floatKeys: floatRowKeys }) + "\n";
  writeFileSync(join(dirname(source), "summary.json"), summaryJson);
  writeFileSync(join(dirname(source), "summary.md"), rendered);
  if (args.length === 3) {
    const destination = join(resolve(args[2]), summary.cliTag);
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(destination, "summary.json"), summaryJson);
    writeFileSync(join(destination, "summary.md"), rendered);
    writeFileSync(join(destination, "results.json.gz"), gzipDeterministic(readFileSync(source)));
  }
  process.stdout.write(rendered + "\n");
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    if (error instanceof SystemExitError) {
      process.stderr.write(error.message + "\n");
      process.exit(1);
    }
    throw error;
  }
}
