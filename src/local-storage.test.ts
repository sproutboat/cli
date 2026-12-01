import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBroker, encodeV1 } from "./broker";

const MAIN = resolve(import.meta.dir, "main.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PINNED = "kv_0123456789abcdef01234567";

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "sb-local-storage-"));
  roots.push(dir);
  writeFileSync(
    join(dir, "sproutboat.jsonc"),
    JSON.stringify({
      name: "demo",
      main: "src/index.js",
      compatibility_date: "2026-09-07",
      kv_namespaces: ["KV", { binding: "PIN", id: PINNED }],
      r2_buckets: ["FILES"],
    }),
  );
  return dir;
}

// A closed port: a command that tried the network would fail, so these also prove local never calls out.
const DEAD = "http://127.0.0.1:9";

async function cli(dir: string, args: string[], stdin?: string) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      NO_COLOR: "1",
      SPROUTBOAT_NO_UPDATE_CHECK: "1",
      SPROUTBOAT_API_URL: DEAD,
      SPROUTBOAT_TOKEN: "",
      SPROUTBOAT_API_TOKEN: "",
    },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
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

/** The broker as `sproutboat dev` opens it (dev.ts): the same files, and the binding lists the build bakes. */
function devBroker(dir: string) {
  const state = join(dir, ".sproutboat/dev");
  return createBroker({
    db: join(state, "state.sqlite"),
    dataDir: join(state, "d1"),
    resourceDir: join(state, "resources"),
    token: "t",
    bindings: { kv: ["KV", "PIN"], r2: ["FILES"], resources: { PIN: { kind: "kv", id: PINNED } } },
  });
}

describe("kv key and bulk act on local dev storage by default", () => {
  test("put, get, list and delete round trip with no endpoint, and delete asks nothing", async () => {
    const dir = project();
    const put = await cli(dir, ["kv", "key", "put", "greeting", "hello", "--binding", "KV"]);
    expect(put.code, put.stderr).toBe(0);
    expect(put.stderr).toContain("Resource location: local");
    expect((await cli(dir, ["kv", "key", "get", "greeting", "--binding", "KV", "--text"])).stdout).toBe("hello\n");
    expect(JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV"])).stdout)).toEqual({
      keys: ["greeting"],
      cursor: null,
    });
    const gone = await cli(dir, ["kv", "key", "delete", "greeting", "--binding", "KV"]);
    expect(gone.code, gone.stderr).toBe(0);
    expect(gone.stdout).toContain("deleted greeting");
    const missing = await cli(dir, ["kv", "key", "get", "greeting", "--binding", "KV"]);
    // Wrangler 4: "Value not found", and the command still succeeds.
    expect(missing.code).toBe(0);
    expect(missing.stderr).toContain("Value not found");
  });

  test("--local is accepted, --persist-to moves the state, --local with --remote is refused", async () => {
    const dir = project();
    const put = await cli(dir, ["kv", "key", "put", "a", "1", "--binding", "KV", "--local", "--persist-to", "state"]);
    expect(put.code, put.stderr).toBe(0);
    expect(existsSync(join(dir, "state/state.sqlite"))).toBe(true);
    expect(existsSync(join(dir, ".sproutboat/dev/state.sqlite"))).toBe(false);
    expect(
      (await cli(dir, ["kv", "key", "get", "a", "--binding", "KV", "--text", "--persist-to", "state"])).stdout,
    ).toBe("1\n");
    expect((await cli(dir, ["kv", "key", "get", "a", "--binding", "KV", "--local", "--remote"])).code).toBe(2);
    // The inline spelling lands in the same place.
    await cli(dir, ["kv", "key", "put", "b", "2", "--binding=KV", "--persist-to=other"]);
    expect(existsSync(join(dir, "other/state.sqlite"))).toBe(true);
  });

  test("a value comes from --path or stdin; --output writes a file", async () => {
    const dir = project();
    writeFileSync(join(dir, "v.txt"), "from a file");
    await cli(dir, ["kv", "key", "put", "f", "--path", "v.txt", "--binding", "KV"]);
    await cli(dir, ["kv", "key", "put", "s", "--binding", "KV"], "from stdin");
    expect((await cli(dir, ["kv", "key", "get", "f", "--binding", "KV", "--text"])).stdout).toBe("from a file\n");
    expect((await cli(dir, ["kv", "key", "get", "s", "--binding", "KV", "--text"])).stdout).toBe("from stdin\n");
    await cli(dir, ["kv", "key", "get", "s", "--binding", "KV", "--output", "out.txt"]);
    expect(readFileSync(join(dir, "out.txt"), "utf8")).toBe("from stdin");
  });

  test("bulk put, get and delete; a prefix and a limit page the listing", async () => {
    const dir = project();
    writeFileSync(
      join(dir, "rows.json"),
      JSON.stringify([
        { key: "a:1", value: "one" },
        { key: "a:2", value: "two" },
        { key: "b:1", value: "three", metadata: { n: 3 } },
      ]),
    );
    writeFileSync(join(dir, "keys.json"), JSON.stringify(["a:1", "nope"]));
    const put = await cli(dir, ["kv", "bulk", "put", "rows.json", "--binding", "KV"]);
    expect(JSON.parse(put.stdout)).toEqual({ written: 3, failures: [] });
    expect(JSON.parse((await cli(dir, ["kv", "bulk", "get", "keys.json", "--binding", "KV"])).stdout)).toEqual([
      { key: "a:1", value: "one" },
      { key: "nope", value: null },
    ]);
    expect(
      JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV", "--prefix", "a:"])).stdout).keys,
    ).toEqual(["a:1", "a:2"]);
    const page = JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV", "--limit", "2"])).stdout);
    expect(page).toEqual({ keys: ["a:1", "a:2"], cursor: "a:2" });
    const refused = await cli(dir, ["kv", "bulk", "delete", "keys.json", "--binding", "KV"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("requires --yes");
    const deleted = await cli(dir, ["kv", "bulk", "delete", "keys.json", "--binding", "KV", "-f"]);
    expect(JSON.parse(deleted.stdout)).toEqual({ deleted: 2, failures: [] });
  });

  test("the namespace is a binding of this project: by --binding, by a pinned id, or by the old positional name", async () => {
    const dir = project();
    await cli(dir, ["kv", "key", "put", "k", "v", "--namespace-id", PINNED]);
    expect((await cli(dir, ["kv", "key", "get", "k", "--binding", "PIN", "--text"])).stdout).toBe("v\n");
    // A binding that pins an id keeps its data in resources/<id>.sqlite, as the dev server does.
    expect(existsSync(join(dir, `.sproutboat/dev/resources/${PINNED}.sqlite`))).toBe(true);
    await cli(dir, ["kv", "key", "put", "KV", "k2", "v2"]);
    expect((await cli(dir, ["kv", "key", "get", "k2", "--binding", "KV", "--text"])).stdout).toBe("v2\n");
    const unknown = await cli(dir, ["kv", "key", "get", "k", "--binding", "NOPE"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('no KV binding "NOPE" in the config (it has: KV, PIN)');
    expect((await cli(dir, ["kv", "key", "get", "k", "--namespace-id", "kv_ffffffffffffffffffffffff"])).code).toBe(1);
  });
});

describe("the CLI and the dev server read and write the same files", () => {
  test("KV: what the CLI writes the broker reads, and what an app writes the CLI reads", async () => {
    const dir = project();
    await cli(dir, ["kv", "key", "put", "from-cli", "hello", "--binding", "KV"]);
    await cli(dir, ["kv", "key", "put", "pinned", "hi", "--binding", "PIN"]);
    const broker = devBroker(dir);
    try {
      expect(await broker.dispatch({ op: "kv.get", ns: "KV", key: "from-cli" })).toMatchObject({
        found: true,
        value: "hello",
      });
      expect(await broker.dispatch({ op: "kv.get", ns: "PIN", key: "pinned" })).toMatchObject({
        found: true,
        value: "hi",
      });
      await broker.dispatch({ op: "kv.put", ns: "KV", key: "from-app", value: "text" });
      // An app that stores bytes keeps one byte per character; the CLI reads them back as UTF-8 text.
      await broker.dispatch({
        op: "kv.put",
        ns: "KV",
        key: "bytes",
        value: Buffer.from("héllo", "utf8").toString("latin1"),
        binary: true,
      });
    } finally {
      broker.close();
    }
    expect((await cli(dir, ["kv", "key", "get", "from-app", "--binding", "KV", "--text"])).stdout).toBe("text\n");
    expect((await cli(dir, ["kv", "key", "get", "bytes", "--binding", "KV", "--text"])).stdout).toBe("héllo\n");
    expect(JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV"])).stdout).keys).toEqual([
      "bytes",
      "from-app",
      "from-cli",
    ]);
  });

  test("R2: bytes round trip unchanged, the etag is the MD5, and the broker sees the object", async () => {
    const dir = project();
    const bytes = new Uint8Array([0, 255, 128, 10, 13, 200, 1, 2, 3, 0xc3, 0x28]);
    writeFileSync(join(dir, "blob.bin"), bytes);
    const put = await cli(dir, [
      "r2",
      "object",
      "put",
      "FILES/dir/blob.bin",
      "--file",
      "blob.bin",
      "--content-type",
      "application/x-test",
    ]);
    expect(put.code, put.stderr).toBe(0);
    expect(put.stderr).toContain(createHash("md5").update(bytes).digest("hex"));
    const got = Bun.spawn([process.execPath, MAIN, "r2", "object", "get", "FILES/dir/blob.bin", "--pipe"], {
      cwd: dir,
      env: { ...process.env, SPROUTBOAT_NO_UPDATE_CHECK: "1", SPROUTBOAT_API_URL: DEAD },
      stdout: "pipe",
      stderr: "ignore",
    });
    expect(new Uint8Array(await new Response(got.stdout).arrayBuffer())).toEqual(bytes);
    const broker = devBroker(dir);
    try {
      const head = await broker.dispatch({ op: "r2.head", bucket: "FILES", key: "dir/blob.bin" });
      expect(head).toMatchObject({
        found: true,
        object: { size: bytes.length, httpMetadata: { contentType: "application/x-test" } },
      });
      // What an app writes (a binary frame) the CLI reads.
      const frame = await broker.handleFrame(
        encodeV1(
          { op: "r2.put", bucket: "FILES", key: "app.txt", token: "t", httpMetadata: {}, customMetadata: {} },
          new TextEncoder().encode("by the app"),
        ),
      );
      expect(frame.length).toBeGreaterThan(4);
    } finally {
      broker.close();
    }
    expect((await cli(dir, ["r2", "object", "get", "FILES/app.txt", "--pipe"])).stdout).toBe("by the app");
    const deleted = await cli(dir, ["r2", "object", "delete", "FILES/dir/blob.bin"]);
    expect(deleted.code, deleted.stderr).toBe(0);
    const missing = await cli(dir, ["r2", "object", "get", "FILES/dir/blob.bin", "--pipe"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("The specified key does not exist.");
  });

  test("R2: --persist-to and an unbound bucket", async () => {
    const dir = project();
    writeFileSync(join(dir, "a.txt"), "a");
    expect((await cli(dir, ["r2", "object", "put", "FILES/a", "--file", "a.txt", "--persist-to", "state"])).code).toBe(
      0,
    );
    expect(existsSync(join(dir, "state/state.sqlite"))).toBe(true);
    const unbound = await cli(dir, ["r2", "object", "get", "OTHER/a", "--pipe"]);
    expect(unbound.code).toBe(1);
    expect(unbound.stderr).toContain('no R2 binding "OTHER"');
  });
});
