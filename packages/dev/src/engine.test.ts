import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmitError } from "@sproutboat/emit";
import {
  checkDevToolchain,
  createDevEngine,
  DevEngineError,
  DevEngineUnavailable,
  ENGINE_API,
  type DevEngine,
  type DevLogEvent,
  type DevModule,
} from "./index";
import { workerDirName } from "./engine";

const SOURCE = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    console.log("hit " + url.pathname);
    if (url.pathname === "/put") { await env.KV.put("k", "v1"); return new Response("ok"); }
    const v = await env.KV.get("k");
    return Response.json({ greeting: env.GREETING, token: env.TOKEN ? env.TOKEN.length : null, kv: v });
  },
};`;

const modules = (source = SOURCE): DevModule[] => [{ name: "index.js", type: "esm", content: source }];
const metadata = (greeting: string, kv = "dev-kv") => ({
  main_module: "index.js",
  compatibility_date: "2026-11-25",
  compatibility_flags: [],
  bindings: [
    { type: "plain_text", name: "GREETING", text: greeting },
    { type: "secret_text", name: "TOKEN" },
    { type: "kv_namespace", name: "KV", namespace_id: kv },
  ],
});

let root: string;
let engine: DevEngine;
const events: DevLogEvent[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-dev-engine-"));
  engine = await createDevEngine({
    stateDir: join(root, "state"),
    buildDir: join(root, "build"),
    log: (event) => events.push(event),
  });
});

afterAll(async () => {
  await engine.close();
  await rm(root, { recursive: true, force: true });
});

test("engine: a Worker with a var, a secret and KV is served, then updated behind the same url", async () => {
  const worker = await engine.serve({
    name: "hello",
    modules: modules(),
    metadata: metadata("local"),
    secrets: { TOKEN: "s3cr3t" },
  });
  expect(worker.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(await (await fetch(worker.url)).json()).toEqual({ greeting: "local", token: 6, kv: null });
  expect(await (await fetch(`${worker.url}/put`)).text()).toBe("ok");
  expect(await (await fetch(worker.url)).json()).toEqual({ greeting: "local", token: 6, kv: "v1" });
  expect(events.some((event) => event.kind === "output" && event.worker === "hello" && event.line === "hit /put")).toBe(
    true,
  );

  const reloaded = await worker.update({ modules: modules(), metadata: metadata("changed") });
  expect(reloaded.editToReadyMs).toBeGreaterThan(0);
  // Same url, new build, same state and the same secret.
  expect(await (await fetch(worker.url)).json()).toEqual({ greeting: "changed", token: 6, kv: "v1" });

  await worker.stop();
  await expect(fetch(worker.url, { signal: AbortSignal.timeout(2_000) })).rejects.toThrow();
}, 180_000);

test("engine: an update the Cloud would refuse rejects with the emit reason and the old build keeps serving", async () => {
  const worker = await engine.serve({
    name: "keeps-serving",
    modules: modules(),
    metadata: metadata("good", "kv-keeps-serving"),
    secrets: { TOKEN: "abc" },
  });
  try {
    const broken = await worker
      .update({ modules: modules("export default {"), metadata: metadata("bad", "kv-keeps-serving") })
      .catch((e) => e);
    if (!(broken instanceof EmitError)) throw broken;
    expect(broken.reason).toBe("syntax-error");
    expect(await (await fetch(worker.url)).json()).toEqual({ greeting: "good", token: 3, kv: null });
    const future = await worker
      .update({
        modules: modules(),
        metadata: { ...metadata("x", "kv-keeps-serving"), compatibility_date: "2999-01-01" },
      })
      .catch((e) => e);
    expect(future).toBeInstanceOf(EmitError);
    expect(await (await fetch(worker.url)).json()).toEqual({ greeting: "good", token: 3, kv: null });
  } finally {
    await worker.stop();
  }
}, 180_000);

test("engine: two workers on one engine are served at once on their own urls; a name is served once", async () => {
  const one = await engine.serve({
    name: "one",
    modules: modules(),
    metadata: metadata("one"),
    secrets: { TOKEN: "1" },
  });
  try {
    const two = await engine.serve({
      name: "two",
      modules: modules(),
      metadata: metadata("two"),
      secrets: { TOKEN: "22" },
    });
    try {
      expect(one.url).not.toBe(two.url);
      expect(await (await fetch(one.url)).json()).toMatchObject({ greeting: "one" });
      expect(await (await fetch(two.url)).json()).toMatchObject({ greeting: "two" });
      await expect(engine.serve({ name: "one", modules: modules(), metadata: metadata("again") })).rejects.toThrow(
        "already served",
      );
    } finally {
      await two.stop();
    }
  } finally {
    await one.stop();
  }
}, 180_000);

test("engine: a rejected first build leaves nothing running and the name free", async () => {
  const refused = await engine
    .serve({ name: "refused", modules: modules("export default {"), metadata: metadata("x") })
    .catch((e) => e);
  expect(refused).toBeInstanceOf(EmitError);
  const worker = await engine.serve({
    name: "refused",
    modules: modules(),
    metadata: metadata("ok"),
    secrets: { TOKEN: "t" },
  });
  await worker.stop();
}, 180_000);

test("engine: a missing toolchain is a typed error with the exact fix, never a fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sb-dev-empty-path-"));
  const path = process.env.PATH;
  process.env.PATH = dir;
  try {
    const report = await checkDevToolchain();
    expect(report.ok).toBe(false);
    for (const problem of report.problems) {
      expect(problem).toBeInstanceOf(DevEngineUnavailable);
      expect(problem.fix.length).toBeGreaterThan(0);
    }
    expect(report.problems.map((problem) => problem.reason)).toContain(
      process.platform === "darwin" ? "compiler" : "toolchain",
    );
    const refused = await createDevEngine({ stateDir: join(dir, "s"), buildDir: join(dir, "b") }).catch((e) => e);
    if (!(refused instanceof DevEngineUnavailable)) throw refused;
    expect(refused.message).toContain(refused.fix);
    if (process.platform === "darwin") expect(refused.fix).toBe("Run `xcode-select --install`.");
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
});

test("engine: the toolchain check passes on a machine that can run it, and says what it looked at", async () => {
  const report = await checkDevToolchain();
  expect(report.problems).toEqual([]);
  expect(report.ok).toBe(true);
  expect(report.toolchain?.porffor.version).toBeTruthy();
  expect(ENGINE_API).toBe(1);
});

test("engine: a Worker that uses crypto.subtle is built with BearSSL linked", async () => {
  const source = `export default {
  async fetch() {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc"));
    return new Response([...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""));
  },
};`;
  const worker = await engine.serve({
    name: "subtle",
    modules: modules(source),
    metadata: { main_module: "index.js", compatibility_date: "2026-11-25", compatibility_flags: [], bindings: [] },
  });
  try {
    expect(await (await fetch(worker.url)).text()).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  } finally {
    await worker.stop();
  }
}, 180_000);

test("engine: closing during the first build leaves nothing running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sb-dev-close-"));
  const closing = await createDevEngine({ stateDir: join(dir, "state"), buildDir: join(dir, "build") });
  try {
    const serving = closing.serve({
      name: "late",
      modules: modules(),
      metadata: metadata("x"),
      secrets: { TOKEN: "t" },
    });
    const outcome = serving.then(
      () => "served",
      (error) => (error instanceof Error ? error.message : String(error)),
    );
    await closing.close();
    expect(await outcome).toBe("the dev engine is closed");
    await expect(closing.serve({ name: "after", modules: modules(), metadata: metadata("x") })).rejects.toThrow(
      "closed",
    );
    const left = await Array.fromAsync(
      new Bun.Glob("candidates/*").scan({ cwd: join(dir, "build"), onlyFiles: false }),
    );
    for (let tries = 0; left.length > 0 && tries < 20; tries++) {
      await Bun.sleep(100);
      left.length = 0;
      left.push(
        ...(await Array.fromAsync(new Bun.Glob("candidates/*").scan({ cwd: join(dir, "build"), onlyFiles: false }))),
      );
    }
    expect(left).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 180_000);

const durable = (who: string) => `import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  async bump() {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
  async arm() {
    await this.ctx.storage.setAlarm(Date.now() + 600);
    return true;
  }
  async alarm() {
    console.log("alarm ${who}");
  }
}
export default {
  async fetch(request, env) {
    const stub = env.COUNTER.getByName("same");
    return Response.json(new URL(request.url).pathname === "/arm" ? await stub.arm() : await stub.bump());
  },
};`;
const durableMetadata = {
  main_module: "index.js",
  compatibility_date: "2026-11-25",
  compatibility_flags: [],
  bindings: [{ type: "durable_object_namespace", name: "COUNTER", class_name: "Counter" }],
  migrations: { new_tag: "v1", new_sqlite_classes: ["Counter"] },
};

test("engine: two workers with a same-named Durable Object class keep separate storage and each one's alarm fires on its own worker", async () => {
  const alpha = await engine.serve({ name: "do-alpha", modules: modules(durable("alpha")), metadata: durableMetadata });
  try {
    const beta = await engine.serve({ name: "do-beta", modules: modules(durable("beta")), metadata: durableMetadata });
    try {
      expect(await (await fetch(alpha.url)).json()).toBe(1);
      expect(await (await fetch(alpha.url)).json()).toBe(2);
      // The same class and the same object name, on the other worker: its own object, not alpha's.
      expect(await (await fetch(beta.url)).json()).toBe(1);
      expect(await (await fetch(alpha.url)).json()).toBe(3);
      await fetch(`${alpha.url}/arm`);
      await fetch(`${beta.url}/arm`);
      const fired = () =>
        events.flatMap((event) => (event.kind === "output" && event.line.startsWith("alarm ") ? [event] : []));
      for (let tries = 0; fired().length < 2 && tries < 100; tries++) await Bun.sleep(100);
      await Bun.sleep(1_200); // a stolen alarm would be delivered a second time or to the wrong worker by now
      const lines = fired().map((event) => `${event.worker}: ${event.line}`);
      expect(lines.sort()).toEqual(["do-alpha: alarm alpha", "do-beta: alarm beta"]);
    } finally {
      await beta.stop();
    }
  } finally {
    await alpha.stop();
  }
}, 180_000);

test("engine: stop() keeps the name taken until the update in flight is gone; the name is free after", async () => {
  const worker = await engine.serve({
    name: "stopping",
    modules: modules(),
    metadata: metadata("a"),
    secrets: { TOKEN: "t" },
  });
  const update = worker.update({ modules: modules(), metadata: metadata("b") }).catch((e) => e);
  await Bun.sleep(1_500); // the update's compile is under way
  const stopping = worker.stop();
  expect(worker.stop()).toBe(stopping); // one promise for every caller
  const during = await engine.serve({ name: "stopping", modules: modules(), metadata: metadata("c") }).catch((e) => e);
  expect(during).toBeInstanceOf(DevEngineError);
  expect(during.code).toBe("name-in-use");
  await stopping;
  const aborted = await update;
  expect(aborted).toBeInstanceOf(DevEngineError);
  expect(aborted.code).toBe("worker-stopped");
  const again = await engine.serve({
    name: "stopping",
    modules: modules(),
    metadata: metadata("d"),
    secrets: { TOKEN: "t" },
  });
  expect(await (await fetch(again.url)).json()).toMatchObject({ greeting: "d" });
  await again.stop();
  expect(await worker.update({ modules: modules(), metadata: metadata("e") }).catch((e) => e)).toMatchObject({
    code: "worker-stopped",
  });
}, 180_000);

test("engine: a port that is taken is a typed error and leaves the name free", async () => {
  const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") });
  try {
    const refused = await engine
      .serve({
        name: "busy-port",
        modules: modules(),
        metadata: metadata("x"),
        secrets: { TOKEN: "t" },
        port: taken.port,
      })
      .catch((e) => e);
    expect(refused).toBeInstanceOf(DevEngineError);
    expect(refused.code).toBe("port-in-use");
    const worker = await engine.serve({
      name: "busy-port",
      modules: modules(),
      metadata: metadata("x"),
      secrets: { TOKEN: "t" },
    });
    await worker.stop();
  } finally {
    taken.stop(true);
  }
}, 180_000);

test("engine: a worker name is one directory, one-to-one, and never `.` or `..`", async () => {
  expect(new Set(["a/b", "a_b", "a.b", "App", "app", "a-b", "é"].map(workerDirName)).size).toBe(7);
  for (const bad of ["", ".", ".."]) expect(() => workerDirName(bad)).toThrow(DevEngineError);
  expect(workerDirName("My Worker/1")).not.toContain("/");
  const refused = await engine.serve({ name: "..", modules: modules(), metadata: metadata("x") }).catch((e) => e);
  expect(refused).toBeInstanceOf(DevEngineError);
  expect(refused.code).toBe("invalid-name");
});

test("engine: the sprout gets a minimal environment, not this process's", async () => {
  process.env.SB_TEST_LEAK = "leaked";
  const source = `export default { async fetch() { return Response.json({ leak: process.env.SB_TEST_LEAK ?? null }); } };`;
  const worker = await engine.serve({
    name: "env-check",
    modules: modules(source),
    metadata: {
      main_module: "index.js",
      compatibility_date: "2026-11-25",
      compatibility_flags: ["nodejs_compat"],
      bindings: [],
    },
  });
  try {
    expect(await (await fetch(worker.url)).json()).toEqual({ leak: null });
  } finally {
    delete process.env.SB_TEST_LEAK;
    await worker.stop();
  }
}, 180_000);

test("engine: ids a host pins (Alchemy's `dev:<uuid>`) are made file-safe, and resourceFile names the file the broker writes", async () => {
  const id = "dev:5f0b2c1e-9d57-4f0e-8a77-1d3c1a2b3c4d";
  const worker = await engine.serve({
    name: "pinned",
    modules: modules(),
    metadata: metadata("pinned", id),
    secrets: { TOKEN: "s3cr3t" },
  });
  expect(await (await fetch(`${worker.url}/put`)).text()).toBe("ok");
  expect(engine.resourceFile(id)).toBe(
    join(engine.stateDir, "resources", "dev~3a~5f0b2c1e-9d57-4f0e-8a77-1d3c1a2b3c4d.sqlite"),
  );
  expect(await Bun.file(engine.resourceFile(id)).exists()).toBe(true);
  await worker.stop();
}, 180_000);
