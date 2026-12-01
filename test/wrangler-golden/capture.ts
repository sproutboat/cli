/**
 * Records what Wrangler prints for the steps in scenario.ts: `bun test/wrangler-golden/capture.ts` runs the pinned
 * `wrangler@4.170.0` (through npx, local storage only, no login) in a scratch project and writes wrangler-4.170.0.json.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FILES, STEPS } from "./scenario";

const VERSION = "4.170.0";
const dir = realpathSync(mkdtempSync(join(tmpdir(), "wrangler-golden-")));
mkdirSync(join(dir, "src"));
writeFileSync(join(dir, "src/index.js"), "export default { fetch() { return new Response('x') } }\n");
writeFileSync(
  join(dir, "wrangler.jsonc"),
  JSON.stringify({
    name: "scratch",
    main: "src/index.js",
    compatibility_date: "2025-01-01",
    kv_namespaces: [{ binding: "KV", id: "a".repeat(32) }],
    r2_buckets: [{ binding: "BUCKET", bucket_name: "bucket" }],
    d1_databases: [
      { binding: "DB", database_name: "my-db", database_id: "b".repeat(8) + "-bbbb-bbbb-bbbb-" + "b".repeat(12) },
    ],
  }),
);
for (const [name, text] of Object.entries(FILES)) writeFileSync(join(dir, name), text);

const records = [];
for (const step of STEPS) {
  const child = Bun.spawn(["npx", "-y", `wrangler@${VERSION}`, ...step.args], {
    cwd: dir,
    stdin: step.stdin === undefined ? "ignore" : new Blob([step.stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      CI: "1",
      NO_COLOR: "1",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_LOG_PATH: join(dir, "logs"),
      XDG_CONFIG_HOME: join(dir, "xdg"),
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const bytes = Buffer.from(stdout);
  const isText = Buffer.from(bytes.toString("utf8")).equals(bytes);
  // The clock is not part of what Wrangler prints: a key's expiry and the name of its log file.
  const steady = (text: string) =>
    text
      .replace(/"expiration": \d+/g, '"expiration": 0')
      .replace(/wrangler-\d{4}-\d\d-\d\d_[\d_-]+\.log/g, "wrangler-<time>.log");
  records.push({
    args: step.args,
    stdin: step.stdin,
    code,
    ...(isText ? { stdout: steady(bytes.toString("utf8")) } : { stdoutBase64: bytes.toString("base64") }),
    stderr: steady(stderr.replace(/^npm notice.*\n/gm, "").replaceAll(dir, "<dir>")),
  });
  console.error(`${code} wrangler ${step.args.join(" ")}`);
}
// In a terminal Wrangler prints a table instead of JSON; `script` (BSD syntax, so macOS) gives it one.
const QUERY = "SELECT id, name, n FROM t";
const env = {
  ...process.env,
  CI: "1",
  NO_COLOR: "1",
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_LOG_PATH: join(dir, "logs"),
  XDG_CONFIG_HOME: join(dir, "xdg"),
};
const json = Bun.spawnSync(["npx", "-y", `wrangler@${VERSION}`, "d1", "execute", "DB", "--command", QUERY, "--json"], {
  cwd: dir,
  env,
  stdin: "ignore",
});
const tty = Bun.spawnSync(
  ["script", "-q", "/dev/null", "npx", "-y", `wrangler@${VERSION}`, "d1", "execute", "DB", "--command", QUERY],
  { cwd: dir, env, stdin: "ignore" },
);
const lines = tty.stdout.toString("utf8").replaceAll("\r", "").split("\n");
const from = lines.findIndex((line) => line.startsWith("┌"));
const to = lines.findIndex((line) => line.startsWith("└"));
const table = {
  query: QUERY,
  rows: JSON.parse(json.stdout.toString("utf8"))[0].results,
  text: from >= 0 && to > from ? lines.slice(from, to + 1).join("\n") : undefined,
};
writeFileSync(
  resolve(import.meta.dir, `wrangler-${VERSION}.json`),
  `${JSON.stringify({ version: VERSION, records, table }, null, 2)}\n`,
);
rmSync(dir, { recursive: true, force: true });
