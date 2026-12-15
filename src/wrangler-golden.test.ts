import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { FILES, STEPS } from "../test/wrangler-golden/scenario";
import { renderTable } from "./wrangler-output";

/**
 * Each step of test/wrangler-golden/scenario.ts runs here and is compared with what Wrangler 4.170.0 printed for it
 * (capture.ts). Only the chrome rules below are applied: Wrangler's banner, error frame and help dump, and the few
 * facts that differ (the config file, a store's id, the state directory).
 */
type Capture = { args: string[]; stdin?: string; code: number; stdout?: string; stdoutBase64?: string; stderr: string };
const golden: {
  version: string;
  records: Capture[];
  table: { rows: Record<string, string | number | null>[]; text: string };
} = JSON.parse(readFileSync(resolve(import.meta.dir, "../test/wrangler-golden/wrangler-4.170.0.json"), "utf8"));

const MAIN = resolve(import.meta.dir, "main.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const DURATION = /("duration": )\d+(\.\d+)?|(in )\d+\.\d\d(ms)/g;

/** Wrangler's stdout with its chrome taken out and the sproutboat spellings put in. */
function wranglerOut(record: Capture): string {
  let text =
    record.stdoutBase64 === undefined
      ? (record.stdout ?? "")
      : Buffer.from(record.stdoutBase64, "base64").toString("latin1");
  text = stripVTControlCharacters(text);
  // the yargs help dump that follows a usage error: this CLI prints the usage line on stderr
  if (text.includes("\nGLOBAL FLAGS\n")) return "";
  text = text
    .replace(/^\n ⛅️ wrangler [\d.]+\n─+\n/, "")
    .replace(/\nIf you think this is a bug then please create an issue at \S+\n/, "")
    .replaceAll(".wrangler/state/v3/d1", ".sproutboat/dev/d1")
    .replaceAll("wrangler command", "sproutboat command")
    .replace(/ \(id: "a{32}"\)/g, "")
    .replaceAll("(bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb)", "(DB)")
    .replace(/ at offset \d+: SQLITE_ERROR/, "");
  // the blank line Wrangler's error handler adds after what the command already printed
  if (record.stderr !== "" && (text.endsWith("\n\n") || text === "\n")) text = text.slice(0, -1);
  return text;
}

/** The message in Wrangler's `✘ [ERROR]` frame, without the frame, the log-file line or the bug-report link. */
function wranglerErr(stderr: string): string {
  const text = stripVTControlCharacters(stderr)
    .replace(/▲ \[WARNING\] 🚧 `wrangler kv bulk get` is an open beta command[^\n]*\n\n\n/, "")
    .replace(/\n*🪵.*\n?$/s, "")
    .replace(/\n\s*If you think this is a bug, please open an issue at: \S+/, "")
    .replace(/^npm notice.*\n/gm, "")
    .replace("✘ [ERROR] ", "")
    .replaceAll("your wrangler config", "your config")
    .replace(/ at offset \d+: SQLITE_ERROR/, "")
    .replaceAll("your wrangler config", "your config")
    .replace(/ at offset \d+: SQLITE_ERROR/, "")
    // the frame puts a blank line after the first line of a message
    .replace(/^([^\n]*)\n\n(?=\S| {2}\S)/, "$1\n");
  return text
    .split("\n")
    .map((line) => line.replace(/^ {2}/, "").trimEnd())
    .join("\n")
    .trim();
}

/** This CLI's message: its `✗` mark and usage lines, and the notes the config loader adds, are not part of it. */
function ownErr(stderr: string, dir: string): string {
  const lines = stderr.split("\n");
  const kept: string[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (/^ {2}usage: /.test(line)) {
      while (at + 1 < lines.length && /^ {9}\S/.test(lines[at + 1]!)) at += 1;
      continue;
    }
    if (!line.startsWith("! ")) kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/^✗ /, "")
    .replaceAll(dir, "<dir>")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

const norm = (text: string) =>
  text
    .replace(DURATION, (_m, a, _b, c, d) => (a ? `${a}0` : `${c}0.00${d}`))
    .replace(/"expiration": \d+/g, '"expiration": 0');

/** Where the two CLIs say different things on purpose; every entry says why. */
const OWN_ERROR: { match: (args: string[]) => boolean; because: string; expected: (wrangler: string) => string }[] = [
  {
    match: (args) => args.includes("nofile.json") || (args.includes("--path") && args.includes("nofile")),
    because: "only the first line is compared: the second is Node's ENOENT text with an absolute path",
    expected: (wrangler) => wrangler.split("\n")[0]!,
  },
];

describe(`output matches Wrangler ${golden.version}`, () => {
  test("a terminal gets Wrangler's table, with every value as a string", () => {
    const rows = golden.table.rows.map((row) =>
      Object.fromEntries(Object.entries(row).map(([key, value]) => [key, String(value)])),
    );
    expect(renderTable(rows)).toBe(golden.table.text);
  });

  test("every step: stdout, stderr and exit code", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "sb-golden-")));
    roots.push(dir);
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/index.js"), "export default { fetch() { return new Response('x') } }\n");
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "scratch",
        main: "src/index.js",
        compatibility_date: "2025-01-01",
        kv_namespaces: [{ binding: "KV" }],
        r2_buckets: [{ binding: "bucket" }],
        d1_databases: [{ binding: "DB", database_name: "my-db" }],
      }),
    );
    for (const [name, text] of Object.entries(FILES)) writeFileSync(join(dir, name), text);
    expect(golden.records.map((record) => record.args)).toEqual(STEPS.map((step) => step.args));

    const differences: string[] = [];
    for (const record of golden.records) {
      const child = Bun.spawn([process.execPath, MAIN, ...record.args], {
        cwd: dir,
        env: {
          ...process.env,
          NO_COLOR: "1",
          SPROUTBOAT_NO_UPDATE_CHECK: "1",
          SPROUTBOAT_API_URL: "http://127.0.0.1:9",
          SPROUTBOAT_TOKEN: "",
          SPROUTBOAT_API_TOKEN: "",
        },
        stdin: record.stdin === undefined ? "ignore" : new Blob([record.stdin]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const label = `sproutboat ${record.args.join(" ")}`;
      const binary = record.stdoutBase64 !== undefined;
      const ours = norm(Buffer.from(stdout).toString(binary ? "latin1" : "utf8"));
      const theirs = norm(wranglerOut(record));
      if (code !== record.code) differences.push(`${label}: exit ${code}, Wrangler ${record.code}\n${stderr}`);
      if (ours !== theirs)
        differences.push(
          `${label}: stdout\n  ours:     ${JSON.stringify(ours)}\n  Wrangler: ${JSON.stringify(theirs)}`,
        );
      const wantErr = wranglerErr(record.stderr);
      const override = OWN_ERROR.find((entry) => entry.match(record.args));
      const expectedErr = override ? override.expected(wantErr) : wantErr;
      const gotErr = ownErr(stderr, dir);
      const comparable = override ? gotErr.split("\n")[0]! : gotErr;
      if (comparable !== expectedErr)
        differences.push(
          `${label}: stderr\n  ours:     ${JSON.stringify(comparable)}\n  Wrangler: ${JSON.stringify(expectedErr)}`,
        );
    }
    expect(differences.join("\n\n")).toBe("");
  }, 180_000);
});
