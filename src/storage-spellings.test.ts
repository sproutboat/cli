/**
 * The storage commands end to end: on a Sproutboat Cloud the resource verbs and KV key commands (`--remote`) answer with a
 * sentence and call no `/api/*` route, and a usage error exits 2.
 */
import { remoteArgs } from "./remote-args";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";

const MAIN = join(import.meta.dir, "main.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function project(config = `"kv_namespaces": [{ "binding": "registrations" }, { "binding": "PINNED" }]`): string {
  const dir = mkdtempSync(join(tmpdir(), "sb-storage-spellings-"));
  roots.push(dir);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-09-07", ${config} }`,
  );
  writeFileSync(join(dir, "rows.json"), JSON.stringify([{ key: "a", value: "1" }]));
  writeFileSync(join(dir, "keys.json"), JSON.stringify(["a"]));
  return dir;
}

async function cli(dir: string, args: string[], env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, MAIN, ...remoteArgs(args)], {
    cwd: dir,
    env: {
      ...process.env,
      NO_COLOR: "1",
      SPROUTBOAT_NO_UPDATE_CHECK: "1",
      SPROUTBOAT_API_TOKEN: "",
      SPROUTBOAT_TOKEN: "",
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

describe("a usage error exits 2 with the grammar, before any credential or network", () => {
  test("Wrangler spellings with a bad shape, a refused flag or a contradiction", async () => {
    for (const args of [
      ["kv", "namespace", "bogus"],
      ["kv", "key", "get", "a"],
      ["r2", "bucket", "create"],
      ["kv", "namespace", "create", "c", "--preview"],
      ["r2", "bucket", "create", "b", "--jurisdiction", "eu"],
      ["kv", "key", "get", "a", "--binding", "registrations", "--local", "--remote"],
    ]) {
      const run = await cli(project(), args, {});
      // The kv contents commands exit 1 for a bad argument, as Wrangler does; the resource verbs keep 2.
      expect(run.code, args.join(" ")).toBe(args[1] === "key" ? 1 : 2);
      expect(run.stderr).toContain("usage: sproutboat");
    }
  });
});

describe("on Sproutboat Cloud the verbs with no Cloud API answer plainly and call no /api route", () => {
  const cases: string[][] = [
    ["kv", "namespace", "create", "cache"],
    ["kv", "namespace", "list"],
    ["kv", "namespace", "delete", "cache"],
    ["kv", "namespace", "rename", "cache", "--new-name", "store"],
    ["kv", "create", "cache"],
    ["kv", "list"],
    ["kv"],
    ["kv", "key", "put", "a", "1", "--binding", "CACHE"],
    ["kv", "key", "get", "ns", "a"],
    ["kv", "key", "list", "--namespace-id", "kv_1"],
    ["kv", "key", "delete", "a", "--binding", "CACHE"],
    ["kv", "bulk", "put", "rows.json", "--binding", "CACHE"],
    ["kv", "bulk", "get", "keys.json", "--binding", "CACHE"],
    ["kv", "bulk", "delete", "keys.json", "--binding", "CACHE", "-f"],
    ["kv", "export", "ns", "--output", "dump.json"],
    ["r2", "bucket", "create", "files"],
    ["r2", "bucket", "list"],
    ["r2", "bucket", "info", "files"],
    ["r2", "bucket", "delete", "files"],
    ["r2", "create", "files"],
    ["r2", "list"],
    ["d1", "create", "db"],
    ["d1", "list"],
    ["d1", "info", "db"],
    ["d1", "delete", "db"],
    ["d1", "rename", "db", "other"],
    ["queues", "create", "jobs"],
    ["queues", "list"],
    ["queues", "info", "jobs"],
    ["queues", "delete", "jobs"],
  ];
  test("each answers with exit 1 and a sentence, with no credential and no Community route", async () => {
    const cloud = startFakeCloud({ appExists: true });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url };
      const runs = await Promise.all(cases.map((args) => cli(project(), args, env)));
      cases.forEach((args, index) => {
        const run = runs[index]!;
        expect(run.code, `${args.join(" ")}: ${run.stderr}`).toBe(1);
        expect(run.stderr, args.join(" ")).toContain("is not available on Sproutboat Cloud yet");
        expect(run.stderr).not.toMatch(/Community|not logged in|\/api\//);
        expect(run.stdout).toBe("");
      });
      expect(cloud.calls.filter((call) => call.path.startsWith("/api/"))).toEqual([]);
    } finally {
      cloud.stop();
    }
  }, 60_000);

  test("the sentence names the command typed and what works", async () => {
    const cloud = startFakeCloud({ appExists: true });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      const create = await cli(project(), ["kv", "namespace", "create", "cache"], env);
      expect(create.stderr).toContain("kv namespace create is not available");
      expect(create.stderr).toContain("sproutboat deploy");
      const d1 = await cli(project(), ["d1", "list"], env);
      expect(d1.stderr).toContain("d1 execute <BINDING> --remote");
      const key = await cli(project(), ["kv", "key", "get", "a", "--binding", "CACHE"], env);
      expect(key.stderr).toContain("kv key get --remote is not available");
      expect(key.stderr).toContain("sproutboat dev");
    } finally {
      cloud.stop();
    }
  });

  test("a usage error is still a usage error (exit 1 for kv contents, as Wrangler), and d1 execute and r2 object are not gated", async () => {
    const cloud = startFakeCloud({ appExists: true, r2: ["FILES"] });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      const bad = await cli(project(), ["kv", "key", "get", "a"], env);
      expect(bad.code).toBe(1);
      const dir = project(`"r2_buckets": [{ "binding": "FILES", "bucket_name": "files" }]`);
      const put = await cli(dir, ["r2", "object", "put", "FILES/a.txt", "--file", "rows.json"], env);
      expect(put.code, put.stderr).toBe(0);
      expect(cloud.objects.has("FILES/a.txt")).toBe(true);
    } finally {
      cloud.stop();
    }
  });
});
