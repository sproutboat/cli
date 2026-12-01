import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBroker, encodeV1 } from "./broker";
import { localKvBulk, openLocalStore, type KvIo } from "./local-storage";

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
    expect(put.stdout).toBe(
      'Resource location: local \n\nUse --remote if you want to access the remote instance.\n\nWriting the value "hello" to key "greeting" on namespace binding: "KV".\n',
    );
    expect((await cli(dir, ["kv", "key", "get", "greeting", "--binding", "KV", "--text"])).stdout).toBe("hello\n");
    expect((await cli(dir, ["kv", "key", "get", "greeting", "--binding", "KV"])).stdout).toBe("hello");
    expect(JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV"])).stdout)).toEqual([
      { name: "greeting" },
    ]);
    const gone = await cli(dir, ["kv", "key", "delete", "greeting", "--binding", "KV"]);
    expect(gone.code, gone.stderr).toBe(0);
    expect(gone.stdout).toContain('Deleting the key "greeting" on namespace binding: "KV".');
    const missing = await cli(dir, ["kv", "key", "get", "greeting", "--binding", "KV"]);
    // Wrangler 4: "Value not found" on stdout, and the command still succeeds.
    expect(missing.code).toBe(0);
    expect(missing.stdout).toBe("Value not found\n");
  });

  test("--ttl, --expiration and --metadata are kept and listed; a ttl under 60 is refused as Wrangler does", async () => {
    const dir = project();
    const put = await cli(dir, [
      "kv",
      "key",
      "put",
      "m",
      "v",
      "--binding",
      "KV",
      "--ttl",
      "120",
      "--metadata",
      '{"n":1}',
    ]);
    expect(put.stdout).toEndWith('on namespace binding: "KV" with metadata "{"n":1}".\n');
    await cli(dir, ["kv", "key", "put", "e", "v", "--binding", "KV", "--expiration", "4102444800"]);
    const [e, m] = JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV"])).stdout);
    expect(e).toEqual({ name: "e", expiration: 4102444800 });
    expect(m.name).toBe("m");
    expect(m.metadata).toEqual({ n: 1 });
    expect(m.expiration).toBeGreaterThan(Date.now() / 1000);
    const short = await cli(dir, ["kv", "key", "put", "s", "v", "--binding", "KV", "--ttl", "30"]);
    expect(short.code).toBe(1);
    expect(short.stderr).toContain(
      "KV PUT failed: 400 Invalid expiration_ttl of 30. Expiration TTL must be at least 60.",
    );
    expect((await cli(dir, ["kv", "key", "put", "x", "v", "--binding", "KV", "--metadata", "[1]"])).stderr).toContain(
      "--metadata must be a JSON object. Received: [1]",
    );
  });

  test("a bulk delete in a terminal asks first (default yes), and a no deletes nothing", async () => {
    const dir = project();
    await cli(dir, ["kv", "key", "put", "a", "1", "--binding", "KV"]);
    writeFileSync(join(dir, "keys.json"), '["a"]');
    const config = { name: "demo", main: "x.js", compatibility_date: "2026-09-07", kv_namespaces: ["KV"] };
    const store = openLocalStore({ projectDir: dir, config });
    try {
      const out: string[] = [];
      const asked: string[] = [];
      const io = (answer: boolean): KvIo => ({
        write: (bytes) => void out.push(Buffer.from(bytes).toString()),
        log: (line) => void out.push(`${line}\n`),
        warn: () => {},
        readFile: async (path) => readFileSync(join(dir, path)),
        interactive: true,
        confirm: async (question) => (asked.push(question), answer),
      });
      const ns = { binding: "KV", display: 'binding: "KV"' };
      await localKvBulk(store, ns, "delete", "keys.json", [], io(false));
      expect(asked).toEqual([
        'Are you sure you want to delete all the keys read from "keys.json" from kv-namespace binding: "KV"?',
      ]);
      expect(out.join("")).toEndWith('Not deleting keys read from "keys.json".\n');
      expect(JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV"])).stdout)).toEqual([{ name: "a" }]);
      await localKvBulk(store, ns, "delete", "keys.json", [], io(true));
      expect(out.join("")).toEndWith("Success!\n");
    } finally {
      store.close();
    }
    expect(JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV"])).stdout)).toEqual([]);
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
    expect((await cli(dir, ["kv", "key", "get", "a", "--binding", "KV", "--local", "--remote"])).code).toBe(1);
    // The inline spelling lands in the same place.
    await cli(dir, ["kv", "key", "put", "b", "2", "--binding=KV", "--persist-to=other"]);
    expect(existsSync(join(dir, "other/state.sqlite"))).toBe(true);
  });

  test("a value comes from a --path file, bytes included; stdin and --output are Wrangler's absences", async () => {
    const dir = project();
    writeFileSync(join(dir, "v.txt"), "from a file");
    await cli(dir, ["kv", "key", "put", "f", "--path", "v.txt", "--binding", "KV"]);
    expect((await cli(dir, ["kv", "key", "get", "f", "--binding", "KV", "--text"])).stdout).toBe("from a file\n");
    // Bytes that are not UTF-8 come back as they went in.
    writeFileSync(join(dir, "b.bin"), new Uint8Array([1, 2, 255]));
    await cli(dir, ["kv", "key", "put", "b", "--path", "b.bin", "--binding", "KV"]);
    const raw = Bun.spawn([process.execPath, MAIN, "kv", "key", "get", "b", "--binding", "KV"], {
      cwd: dir,
      env: { ...process.env, SPROUTBOAT_NO_UPDATE_CHECK: "1", SPROUTBOAT_API_URL: DEAD },
      stdout: "pipe",
      stderr: "ignore",
    });
    expect([...new Uint8Array(await new Response(raw.stdout).arrayBuffer())]).toEqual([1, 2, 255]);
    // Wrangler has no stdin value and no --output on get, so neither does this.
    const noValue = await cli(dir, ["kv", "key", "put", "s", "--binding", "KV"], "from stdin");
    expect(noValue.code).toBe(1);
    expect(noValue.stderr).toContain("exactly one of <value> and --path must be provided");
    expect((await cli(dir, ["kv", "key", "get", "f", "--binding", "KV", "--output", "o.txt"])).stderr).toContain(
      "Unknown argument: output",
    );
  });

  test("bulk put, get and delete, and a prefix filters the listing", async () => {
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
    expect(put.stdout).toEndWith("Success!\n");
    expect(JSON.parse((await cli(dir, ["kv", "bulk", "get", "keys.json", "--binding", "KV"])).stdout)).toEqual({
      "a:1": { value: "one" },
      nope: { value: null },
    });
    expect(JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV", "--prefix", "a:"])).stdout)).toEqual([
      { name: "a:1" },
      { name: "a:2" },
    ]);
    // The listing is every key, with its metadata as the object that was stored.
    expect(JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV"])).stdout)[2]).toEqual({
      name: "b:1",
      metadata: { n: 3 },
    });
    // Without -f a non-interactive delete goes ahead, as Wrangler's does, and says it assumed yes.
    const deleted = await cli(dir, ["kv", "bulk", "delete", "keys.json", "--binding", "KV"]);
    expect(deleted.code, deleted.stderr).toBe(0);
    expect(deleted.stdout).toContain("🤖 Using fallback value in non-interactive context: yes");
    expect(deleted.stdout).toEndWith("Success!\n");
    expect(JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV"])).stdout)).toEqual([
      { name: "a:2" },
      { name: "b:1", metadata: { n: 3 } },
    ]);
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
    expect(unknown.stderr).toContain('No KV namespace with binding "NOPE" was found in the "kv_namespaces" section');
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
    expect(JSON.parse((await cli(dir, ["kv", "key", "list", "--binding", "KV"])).stdout)).toEqual([
      { name: "bytes" },
      { name: "from-app" },
      { name: "from-cli" },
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
    expect(put.stdout).toEndWith('Creating object "dir/blob.bin" in bucket "FILES".\nUpload complete.\n');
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
        object: {
          size: bytes.length,
          md5: createHash("md5").update(bytes).digest("hex"),
          httpMetadata: { contentType: "application/x-test" },
        },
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
