import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmitError } from "@sproutboat/emit";
import {
  checkDevToolchain,
  createDevEngine,
  DevEngineUnavailable,
  ENGINE_API,
  type DevEngine,
  type DevLogEvent,
  type DevModule,
} from "./index";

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
  expect(fetch(worker.url, { signal: AbortSignal.timeout(2_000) })).rejects.toThrow();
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
      expect(engine.serve({ name: "one", modules: modules(), metadata: metadata("again") })).rejects.toThrow(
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
