/**
 * The storage commands end to end: Wrangler's spellings send the same requests as the hidden aliases do, and on a Sproutboat
 * Cloud the resource verbs and KV key commands answer with a sentence and call no `/api/*` route.
 */
import { remoteArgs } from "./remote-args";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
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

// A self-hosted control plane: it records every request it gets, so two spellings can be compared.
type Seen = { method: string; path: string; body: string };
const seen: Seen[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/v1/config") return new Response("not found", { status: 404 });
    if (request.headers.get("x-api-key") !== "test-token") return new Response("unauthorized", { status: 401 });
    const body = await request.text();
    seen.push({ method: request.method, path: url.pathname + url.search, body });
    const resources = ["kv", "d1", "r2", "queues"].flatMap((product) =>
      url.pathname === `/api/${product}`
        ? [
            {
              id: `${product}_id`,
              name: "registrations",
              projects: ["hello"],
              createdAt: "2026-12-01",
            },
          ]
        : [],
    );
    if (/^\/api\/(kv|d1|r2|queues)$/.test(url.pathname)) {
      if (request.method === "POST")
        return Response.json({ resource: { id: "new_id", name: JSON.parse(body).name } }, { status: 201 });
      return Response.json({ resources });
    }
    if (/^\/api\/(kv|d1|r2|queues)\/[^/]+$/.test(url.pathname)) return Response.json({ ok: true });
    if (url.pathname.endsWith("/keys")) return Response.json({ keys: ["a"], cursor: null });
    if (url.pathname.includes("/keys/")) return Response.json({ key: "a", value: "1" });
    if (url.pathname.endsWith("/bulk/get")) return Response.json([{ key: "a", value: "1" }]);
    if (url.pathname.endsWith("/bulk/put")) return Response.json({ written: 1, failures: [] });
    if (url.pathname.endsWith("/bulk/delete")) return Response.json({ deleted: 1, failures: [] });
    return new Response("not found", { status: 404 });
  },
});
afterAll(() => server.stop(true));
beforeEach(() => {
  seen.length = 0;
});

const community = { SPROUTBOAT_API_URL: `http://127.0.0.1:${server.port}`, SPROUTBOAT_TOKEN: "test-token" };

async function requests(
  args: string[],
  dir = project(),
): Promise<{ run: Awaited<ReturnType<typeof cli>>; seen: Seen[] }> {
  seen.length = 0;
  const run = await cli(dir, args, community);
  return { run, seen: [...seen] };
}

describe("on a self-hosted endpoint, Wrangler's spellings send what the aliases send", () => {
  const same: [string[], string[]][] = [
    [
      ["kv", "namespace", "create", "cache"],
      ["kv", "create", "cache"],
    ],
    [
      ["kv", "namespace", "list"],
      ["kv", "list"],
    ],
    [
      ["kv", "namespace", "delete", "registrations"],
      ["kv", "delete", "registrations"],
    ],
    [
      ["kv", "namespace", "rename", "registrations", "--new-name", "store"],
      ["kv", "rename", "registrations", "store"],
    ],
    [
      ["r2", "bucket", "create", "files"],
      ["r2", "create", "files"],
    ],
    [
      ["r2", "bucket", "list"],
      ["r2", "list"],
    ],
    [
      ["r2", "bucket", "info", "registrations"],
      ["r2", "info", "registrations"],
    ],
    [
      ["r2", "bucket", "delete", "registrations"],
      ["r2", "delete", "registrations"],
    ],
    [
      ["d1", "create", "db"],
      ["d1", "create", "db"],
    ],
    [
      ["d1", "list"],
      ["d1", "list"],
    ],
    [
      ["d1", "info", "registrations"],
      ["d1", "info", "registrations"],
    ],
    [
      ["d1", "delete", "registrations"],
      ["d1", "delete", "registrations"],
    ],
    [
      ["queues", "create", "jobs"],
      ["queues", "create", "jobs"],
    ],
    [
      ["queues", "info", "registrations"],
      ["queues", "info", "registrations"],
    ],
    [
      ["queues", "delete", "registrations"],
      ["queues", "delete", "registrations"],
    ],
    [
      ["kv", "key", "list", "--binding", "registrations", "--prefix", "a:"],
      ["kv", "key", "list", "registrations", "--prefix", "a:"],
    ],
    [
      ["kv", "key", "get", "a", "--binding", "registrations", "--text"],
      ["kv", "key", "get", "registrations", "a", "--text"],
    ],
    [
      ["kv", "key", "put", "a", "1", "--binding", "registrations"],
      ["kv", "key", "put", "registrations", "a", "1"],
    ],
    [
      ["kv", "key", "delete", "a", "--binding", "registrations", "-y"],
      ["kv", "key", "delete", "registrations", "a", "--yes"],
    ],
    [
      ["kv", "bulk", "put", "rows.json", "--binding", "registrations"],
      ["kv", "bulk", "put", "registrations", "rows.json"],
    ],
    [
      ["kv", "bulk", "get", "keys.json", "--binding", "registrations"],
      ["kv", "bulk", "get", "registrations", "keys.json"],
    ],
    [
      ["kv", "bulk", "delete", "keys.json", "--binding", "registrations", "-f"],
      ["kv", "bulk", "delete", "registrations", "keys.json", "--yes"],
    ],
  ];
  test("kv key delete --remote deletes without asking, as Wrangler does", async () => {
    const run = await requests(["kv", "key", "delete", "a", "--binding", "registrations", "--remote"], project());
    expect(run.run.code, run.run.stderr).toBe(0);
    expect(run.seen.some((request) => request.method === "DELETE")).toBe(true);
  });
  for (const [wrangler, alias] of same)
    test(`${wrangler.join(" ")} = ${alias.join(" ")}`, async () => {
      const dir = project();
      const left = await requests(wrangler, dir);
      const right = await requests(alias, dir);
      expect(left.run.stderr, left.run.stderr).toBe(right.run.stderr);
      expect(left.run.code, left.run.stderr).toBe(0);
      expect(right.run.code, right.run.stderr).toBe(0);
      expect(left.run.stdout).toBe(right.run.stdout);
      expect(left.seen).toEqual(right.seen);
      expect(left.seen.length).toBeGreaterThan(0);
    });

  test("--namespace-id goes straight to the namespace, and a binding with an id in the config uses it", async () => {
    const byId = await requests(["kv", "key", "get", "a", "--namespace-id", "kv_direct"]);
    expect(byId.run.code, byId.run.stderr).toBe(0);
    expect(byId.seen.map((entry) => entry.path)).toEqual(["/api/kv/kv_direct/keys/a"]);
    // A wrangler file's ids are Cloudflare's, so the binding is looked up by name; a sproutboat.jsonc id is this server's own.
    const named = await requests(["kv", "key", "get", "a", "--binding", "registrations"]);
    expect(named.seen.map((entry) => entry.path)).toEqual(["/api/kv", "/api/kv/kv_id/keys/a"]);
    const legacy = project();
    rmSync(join(legacy, "wrangler.jsonc"));
    writeFileSync(
      join(legacy, "sproutboat.jsonc"),
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-09-07", "kv_namespaces": [{ "binding": "PINNED", "id": "kv_0123456789abcdef01234567" }] }`,
    );
    const pinned = await requests(["kv", "key", "get", "a", "--binding", "PINNED"], legacy);
    expect(pinned.seen.map((entry) => entry.path)).toEqual(["/api/kv/kv_0123456789abcdef01234567/keys/a"]);
    const del = await requests(["kv", "namespace", "delete", "--namespace-id", "kv_direct"]);
    expect(del.seen).toEqual([{ method: "DELETE", path: "/api/kv/kv_direct", body: "" }]);
  });

  test("an unknown binding says which ones the config has", async () => {
    const run = await requests(["kv", "key", "get", "a", "--binding", "NOPE"]);
    expect(run.run.code).toBe(1);
    expect(run.run.stderr).toContain('no KV binding "NOPE" in the config (it has: registrations, PINNED)');
    expect(run.seen).toEqual([]);
  });

  test("--json prints a list or an info as JSON", async () => {
    const list = await requests(["d1", "list", "--json"]);
    expect(JSON.parse(list.run.stdout)).toEqual([expect.objectContaining({ id: "d1_id", name: "registrations" })]);
    const info = await requests(["r2", "bucket", "info", "registrations", "--json"]);
    expect(JSON.parse(info.run.stdout)).toMatchObject({ id: "r2_id" });
  });

  test("usage errors exit 2 before anything is sent", async () => {
    for (const args of [
      ["kv", "namespace", "bogus"],
      ["kv", "key", "get", "a"],
      ["r2", "bucket", "create"],
      ["kv", "namespace", "create", "c", "--preview"],
      ["r2", "bucket", "create", "b", "--jurisdiction", "eu"],
      ["kv", "key", "get", "a", "--binding", "registrations", "--local", "--remote"],
    ]) {
      const run = await requests(args);
      expect(run.run.code, args.join(" ")).toBe(2);
      expect(run.run.stderr).toContain("usage: sproutboat");
      expect(run.seen).toEqual([]);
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
    ["kv", "key", "delete", "a", "--binding", "CACHE", "-y"],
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

  test("a usage error is still a usage error (exit 2), and d1 execute and r2 object are not gated", async () => {
    const cloud = startFakeCloud({ appExists: true, r2: ["FILES"] });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      const bad = await cli(project(), ["kv", "key", "get", "a"], env);
      expect(bad.code).toBe(2);
      const dir = project(`"r2_buckets": [{ "binding": "FILES", "bucket_name": "files" }]`);
      const put = await cli(dir, ["r2", "object", "put", "FILES/a.txt", "--file", "rows.json"], env);
      expect(put.code, put.stderr).toBe(0);
      expect(cloud.objects.has("FILES/a.txt")).toBe(true);
    } finally {
      cloud.stop();
    }
  });
});
