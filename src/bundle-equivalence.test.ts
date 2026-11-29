// The one-format claim: what the Cloud emits from the CLI's bundle and fromConfig metadata is, from the region marker on, byte for byte what the
// CLI's own emit writes today (so moving the emit to the Cloud changes no deploy). Dates are at the Cloud's floor or after it (an older date is raised there).
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSETS_STORE_MIN_DATE, REGION_MARKER, WORKERS_COMPAT_FLOOR, emitForCloud, fromConfig } from "@sproutboat/emit";
import { emitStandalone } from "./standalone-build";
import type { SproutboatConfig } from "./config";

const HANDLER = `import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject { async fetch() { return new Response("n"); } }
export default { fetch(request, env) { return new Response(env.MODE ?? "hi"); }, async scheduled() {}, async queue() {} };
`;
const PLAIN = `export default { fetch() { return new Response("hi"); } };\n`;

const cases: { label: string; code: string; config: SproutboatConfig }[] = [
  {
    label: "a plain worker",
    code: PLAIN,
    config: { name: "eq-app", main: "src/index.js", compatibility_date: "2026-11-25" },
  },
  {
    label: "vars, a declared secret, kv, d1 and an r2 bucket",
    code: PLAIN,
    config: {
      name: "eq-app",
      main: "src/index.js",
      compatibility_date: "2026-11-25",
      vars: { MODE: "prod" },
      secrets: ["API_KEY"],
      kv_namespaces: ["CACHE"],
      d1_databases: ["DB"],
      r2_buckets: ["FILES"],
    },
  },
  {
    label: "a durable object, a cron and a queue with its consumer",
    code: HANDLER,
    config: {
      name: "eq-app",
      main: "src/index.js",
      compatibility_date: "2026-11-25",
      durable_objects: { COUNTERS: "Counter" },
      triggers: { crons: ["0 3 * * *"] },
      queues: ["JOBS"],
    },
  },
];

for (const { label, code, config } of cases) {
  test(`${label}: emitForCloud(fromConfig) equals the CLI's emit from the region marker on`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-bundle-eq-"));
    try {
      const legacy = await emitStandalone(
        { projectDir: dir, sourcePath: join(dir, "src/index.js"), source: code, config },
        { forCloud: true },
      );
      const file = await readFile(legacy.generatedPath, "utf8");
      const metadata = fromConfig(config, { mainModule: "index.js" });
      const cloud = await emitForCloud(
        { modules: [{ name: "index.js", type: "esm", content: code }], metadata },
        {
          name: "eq-app",
          validation: {
            now: new Date("2026-11-29T12:00:00Z"),
            maxCompatibilityDate: "2026-11-29",
            compatibilityFloor: WORKERS_COMPAT_FLOOR,
            assetStoreMinDate: ASSETS_STORE_MIN_DATE,
          },
        },
      );
      expect(cloud.region).toBe(file.slice(file.indexOf(REGION_MARKER)));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
