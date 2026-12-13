import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleHandler, BundleError, PROCESS_GLOBAL_DATE } from "./bundle";
import { validateHttpSyncSource } from "./source";
import { neutraliseExports } from "./wrap";

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sb-bundle-"));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

test("#89: relative imports are resolved into one module", async () => {
  const dir = project({
    "src/lib/greet.js": `export const greet = () => "hi";`,
    "src/index.js": `import { greet } from "./lib/greet.js";\nexport default { fetch() { return new Response(greet()); } };`,
  });
  try {
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir);
    expect(code).not.toMatch(/^\s*import\s/m);
    expect(code).toContain(`"hi"`);
    // The bundled shape must still read as a handler to both the validator and
    // the compiler, or `check` and `build` disagree about the same file.
    expect(validateHttpSyncSource(code).ok).toBe(true);
    expect(neutraliseExports(code)).toContain("const __sbHandlers =");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#89: a Node API reached through a dependency is still rejected", async () => {
  const dir = project({
    "src/sneaky.js": `export const cwd = () => process.cwd();`,
    "src/index.js": `import { cwd } from "./sneaky.js";\nexport default { fetch() { return new Response(cwd()); } };`,
  });
  try {
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir);
    const result = validateHttpSyncSource(code);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.errors.join(" ")).toContain("Node, Bun, and Deno APIs");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * #132: zod v4 declares its own `process(schema, ctx)`, which a bare `\bprocess\b` match flagged as readily as the Node
 * global. A platform API is always reached through a member access or `new`; a local function call is neither.
 */
test("#132: a locally-declared process() is not the Node global", () => {
  const result = validateHttpSyncSource(
    `function process(x) { return x; }\nvar d={fetch(){return new Response(String(process({})));}};export{d as default};`,
  );
  expect(result.ok).toBe(true);
});

test("#132: process.env, Bun/Deno globals, and new Buffer are still rejected", () => {
  for (const snippet of [
    `var d={fetch(){return new Response(process.env.HOME);}};export{d as default};`,
    `var d={fetch(){return new Response(Bun.file('x').size);}};export{d as default};`,
    `var d={fetch(){return new Response(Deno.env.get('x'));}};export{d as default};`,
    `var d={fetch(){return new Response(Buffer.from('x'));}};export{d as default};`,
    `var d={fetch(){return new Response(new Buffer('x'));}};export{d as default};`,
  ]) {
    const result = validateHttpSyncSource(snippet);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.errors.join(" ")).toContain("Node, Bun, and Deno APIs");
  }
});

// A real bundle comment ended "...unique to this process. The id is..." —
// the sentence-ending period after the word, not member access, still
// matched an earlier version of this fix's own regex.
test("#132: 'process.' at the end of a sentence is not member access", () => {
  const result = validateHttpSyncSource(
    `// a comment unique to this process. The rest follows.\nvar d={fetch(){return new Response("ok");}};export{d as default};`,
  );
  expect(result.ok).toBe(true);
});

test("#132: node: only means something as a specifier-shaped string, not any substring", () => {
  // Shaped like an import specifier -- still rejected.
  expect(
    validateHttpSyncSource(`var d={fetch(){return new Response(require("node:fs"));}};export{d as default};`).ok,
  ).toBe(false);
  // Mid-sentence mention in an ordinary string a dependency happens to build -- not a specifier, must pass.
  expect(
    validateHttpSyncSource(
      `var msg="see node:fs docs";var d={fetch(){return new Response(msg);}};export{d as default};`,
    ).ok,
  ).toBe(true);
});

test("#89: an unresolvable import names the specifier that failed", async () => {
  const dir = project({
    "src/index.js": `import { x } from "./missing.js";\nexport default { fetch() { return new Response(x); } };`,
  });
  try {
    let thrown: Error | null = null;
    try {
      await bundleHandler(join(dir, "src/index.js"), dir);
    } catch (cause) {
      thrown = cause instanceof Error ? cause : new Error(String(cause));
    }
    expect(thrown).toBeInstanceOf(BundleError);
    expect(thrown?.message).toContain("./missing.js");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("neutraliseExports handles the bundled re-export shape, aliases included", () => {
  const bundled = `var src_default = { fetch() {} };\nclass Counter {}\nexport { src_default as default, Counter, Counter as Renamed };`;
  const out = neutraliseExports(bundled);
  expect(out).toContain("const __sbHandlers = src_default;");
  expect(out).toContain('const __sbExports = { "Renamed": Counter };');
  expect(out).not.toContain("const Renamed");
  expect(out).not.toMatch(/^export\s*\{/m);
});

test("neutraliseExports still handles a hand-written inline default export", () => {
  const out = neutraliseExports(`export default { fetch() {} };\nexport class Counter {}`);
  expect(out).toContain("const __sbHandlers = { fetch() {} };");
  expect(out).toContain("class Counter {}");
  expect(out).not.toMatch(/\bexport\s/);
});

test("neutraliseExports handles a minified one-line bundle", () => {
  const out = neutraliseExports(`var d={fetch(){}};export{d as default};`);
  expect(out).toBe(`var d={fetch(){}};const __sbHandlers = d;`);
});

test("a dynamic import() of an app module passes the source check: the runtime answers it as workerd does", () => {
  const result = validateHttpSyncSource(
    `var d={async fetch(){const m=await import("./x.js");return new Response(m.v);}};export{d as default};`,
  );
  expect(result.ok).toBe(true);
});

test("a literal dynamic import() of a Node API is still rejected", () => {
  const result = validateHttpSyncSource(
    `var d={async fetch(){const m=await import("node:fs");return new Response(String(m));}};export{d as default};`,
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("unreachable");
  expect(result.errors.join(" ")).toContain("Node, Bun, and Deno APIs are not supported");
});

test("neutraliseExports rejects a module with no default export", () => {
  expect(neutraliseExports(`export { a };`)).toBeNull();
  expect(neutraliseExports(`const x = 1;`)).toBeNull();
});

/**
 * node:path and node:querystring each need a shim (bundled resolve() calls process.cwd(), tripping the `process.` ban; the
 * querystring polyfill pulls in Bun's Buffer, tripping `Buffer.`); node:url's polyfill is free. This locks in that the
 * bundle passes the capability check and behaves like the real thing.
 */
test("node:path is shimmed to drop the process.cwd() fallback and still pass validation", async () => {
  const dir = project({
    "src/index.js": `import { join, dirname, basename, extname } from "node:path";
export default { fetch() { return new Response(JSON.stringify([join("a","b"), dirname("a/b/c.txt"), basename("a/b.txt"), extname("a/b.txt")])); } };`,
  });
  try {
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir);
    expect(code).not.toMatch(/\bprocess\.[a-zA-Z_$]/);
    expect(code).not.toMatch(/['"`]node:/);
    expect(validateHttpSyncSource(code).ok).toBe(true);

    const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    const response = await mod.default.fetch();
    expect(await response.text()).toBe(JSON.stringify(["a/b", "a/b", "b.txt", ".txt"]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node:querystring is shimmed to drop the Buffer dependency and still pass validation", async () => {
  const dir = project({
    "src/index.js": `import { parse, stringify, escape, unescape } from "node:querystring";
export default { fetch() { return new Response(JSON.stringify([parse("a=1&b=2&b=3"), stringify({a:1,b:[2,3]}), escape("a b&c"), unescape("a%20b%26c")])); } };`,
  });
  try {
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir);
    expect(code).not.toMatch(/\bBuffer\.[a-zA-Z_$]/);
    expect(code).not.toMatch(/['"`]node:/);
    expect(validateHttpSyncSource(code).ok).toBe(true);

    const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    const response = await mod.default.fetch();
    expect(await response.text()).toBe(
      JSON.stringify([{ a: "1", b: ["2", "3"] }, "a=1&b=2&b=3", "a%20b%26c", "a b&c"]),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Found by running a handler through the real Porffor compile, not by auditing the bundle: Bun's node:url polyfill declares
 * `var { URL, URLSearchParams } = globalThis;`, which passes every capability check but Porffor rejects, since `URL` is
 * pre-bound as a global. The shim avoids declaring anything literally named `URL`/`URLSearchParams`.
 */
test("node:url's URL/URLSearchParams are re-exported without declaring a colliding top-level name", async () => {
  const dir = project({
    "src/index.js": `import { URL, format, parse, resolve } from "node:url";
export default { fetch() {
  const u = new URL("http://x.example/a/b?q=1");
  return new Response(JSON.stringify([u.pathname, u.hostname, format(u), parse("http://y.example/p").hostname, resolve("http://z.example/a/", "b")]));
} };`,
  });
  try {
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir);
    expect(code).not.toMatch(/\bvar\s*\{\s*URL\s*,\s*URLSearchParams\s*\}\s*=\s*globalThis/);
    expect(validateHttpSyncSource(code).ok).toBe(true);

    const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    const response = await mod.default.fetch();
    expect(await response.text()).toBe(
      JSON.stringify(["/a/b", "x.example", "http://x.example/a/b?q=1", "y.example", "http://z.example/a/b"]),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("alpha-16 allows Proxy and revocable Proxy handlers", () => {
  for (const expression of ["new Proxy({}, { get: () => 1 }).x", "Proxy.revocable({}, {}).proxy"]) {
    expect(
      validateHttpSyncSource(`var d={fetch(){return new Response(${expression});}};export{d as default};`).ok,
    ).toBe(true);
  }
});

test("cloudflare:workers stays an import for the compiler, and a WorkerEntrypoint default export passes the check", async () => {
  const dir = project({
    "src/index.js":
      `import { WorkerEntrypoint } from "cloudflare:workers";\n` +
      `export default class Service extends WorkerEntrypoint {\n  add(a, b) { return a + b; }\n}\n`,
  });
  try {
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir);
    expect(code).toMatch(/^import\s*\{\s*WorkerEntrypoint\s*\}\s*from\s*"cloudflare:workers"/m);
    expect(validateHttpSyncSource(code)).toEqual({ ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cloudflare:node is refused by name, with the two modules a handler can import", async () => {
  const dir = project({
    "src/index.js":
      `import { httpServerHandler } from "cloudflare:node";\n` +
      `export default { fetch() { return new Response(typeof httpServerHandler); } };\n`,
  });
  try {
    const error = await bundleHandler(join(dir, "src/index.js"), dir).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(BundleError);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain("cloudflare:node is not available in a compiled handler");
    expect(message).toContain("cloudflare:workers and cloudflare:sockets");
    expect(message).not.toContain("Could not resolve");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("from the sockets date a driver bundles with its workerd condition, shimmed net/tls, and a Buffer of its own", async () => {
  const dir = project({
    "node_modules/drv/package.json": JSON.stringify({
      name: "drv",
      exports: { ".": { workerd: "./cf.js", default: "./node.js" } },
    }),
    "node_modules/drv/cf.js": `import net from "net"; export const kind = "workerd"; export const isIp = net.isIP("1.2.3.4"); export const hex = Buffer.from("hi").toString("hex");`,
    "node_modules/drv/node.js": `export const kind = "node"; export const hex = "";`,
    "src/index.js": `import { kind, hex } from "drv"; import { connect } from "cloudflare:sockets"; export default { fetch() { return new Response(kind + hex + typeof connect); } };`,
  });
  try {
    const old = await bundleHandler(join(dir, "src/index.js"), dir, { compatibilityDate: "2026-11-16" });
    expect(old.code).toContain(`"node"`);
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir, { compatibilityDate: "2026-11-17" });
    expect(code).toContain(`"workerd"`);
    expect(code).toContain(`from "cloudflare:sockets"`);
    expect(code).not.toContain(`"node"`);
    expect(validateHttpSyncSource(code, "2026-11-17")).toEqual({ ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a named function expression that shadows a global builtin function is renamed from the sockets date", async () => {
  const dir = project({
    "node_modules/drv/package.json": JSON.stringify({ name: "drv", main: "index.js" }),
    "node_modules/drv/index.js": `exports.escapeIdentifier = function escape(str) { return '"' + str + '"'; };`,
    "src/index.js": `import { escapeIdentifier } from "drv"; export default { fetch() { return new Response(escapeIdentifier("a")); } };`,
  });
  try {
    const old = await bundleHandler(join(dir, "src/index.js"), dir, { compatibilityDate: "2026-11-16" });
    expect(old.code).toMatch(/function escape\(/);
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir, { compatibilityDate: "2026-11-17" });
    expect(code).not.toMatch(/function escape\(/);
    expect(code).toMatch(/function escape_sb\(/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("from the sockets date a bundle may list node:crypto's ciphers, hashes and curves at load time", async () => {
  // Effect's NodeCrypto layer runs `crypto.getCiphers().includes("chacha20-poly1305")` while the module
  // loads. The shim used to lack it, Bun inlined the missing export as `undefined`, and the call threw a
  // message-less TypeError before the first request (Alchemy F6).
  const dir = project({
    "src/index.js": `import * as crypto from "node:crypto"; const chacha = crypto.getCiphers().includes("chacha20-poly1305"); export default { fetch() { return new Response(String(chacha) + crypto.getHashes().length + crypto.getCurves().length); } };`,
  });
  try {
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir, { compatibilityDate: "2026-11-17" });
    expect(code).toContain("function getCiphers()");
    expect(code).not.toMatch(/\bundefined\(\)/);
    expect(validateHttpSyncSource(code, "2026-11-17")).toEqual({ ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bare process.platform in app source: nothing is injected before the process-global date, and it is from it", async () => {
  // Alchemy F6: a pre-bundled provider output reads `process.platform` while it loads. The stub went to node_modules
  // files only, so the app's own bundle hit a missing global and died at init with a null read.
  const dir = project({
    "src/index.js": `const platform = process.platform === "win32" ? "w" : "p"; export default { fetch() { return new Response(platform); } };`,
  });
  try {
    for (const compatibilityDate of ["2026-11-18", "2026-11-22", undefined]) {
      const { code } = await bundleHandler(join(dir, "src/index.js"), dir, { compatibilityDate });
      expect(code).not.toContain("sb-node-process");
      expect(code).not.toContain("wasm32");
    }
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir, { compatibilityDate: PROCESS_GLOBAL_DATE });
    expect(PROCESS_GLOBAL_DATE).toBe("2026-11-23");
    expect(code).toContain(`platform: "linux"`);
    expect(code).toMatch(/\bprocess\d*\.platform\b/);
    expect(validateHttpSyncSource(code, PROCESS_GLOBAL_DATE)).toEqual({ ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("from the process-global date app-owned TypeScript and Buffer get the globals too, and a local binding is left alone", async () => {
  const dir = project({
    "src/util.ts": `export const hex = (s: string): string => Buffer.from(s).toString("hex");`,
    "src/local.js": `export function run(process) { return process.platform; }`,
    "src/index.ts": `import { hex } from "./util"; import { run } from "./local.js";\nconst name: string = process.env.NAME ?? "x";\nexport default { fetch() { return new Response(hex(name) + run({ platform: "p" })); } };`,
  });
  try {
    const { code } = await bundleHandler(join(dir, "src/index.ts"), dir, { compatibilityDate: PROCESS_GLOBAL_DATE });
    expect(code).toContain(`platform: "linux"`);
    expect(code).toMatch(/Buffer/);
    // The injected binding is one `process` for the whole bundle, and the function parameter still shadows it.
    expect(code.match(/arch: "wasm32"/g)?.length).toBe(1);
    expect(validateHttpSyncSource(code, PROCESS_GLOBAL_DATE)).toEqual({ ok: true });
    const old = await bundleHandler(join(dir, "src/index.ts"), dir, { compatibilityDate: "2026-11-22" });
    expect(old.code).not.toContain(`platform: "linux"`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("from the process-global date process.env mirrors the string vars and secrets of globalThis.env, and before it stays empty", async () => {
  const dir = project({
    "node_modules/drv/package.json": JSON.stringify({ name: "drv", main: "index.js" }),
    "node_modules/drv/index.js": `exports.fromDriver = function () { return process.env; };`,
    "src/index.js": `import { fromDriver } from "drv"; globalThis.__sink({ app: process.env, driver: fromDriver() }); export default { fetch() { return new Response("x"); } };`,
  });
  // What the wrapper does before the handler's code runs: `vars` baked in, a secret as a lazy accessor, a KV binding.
  type Seen = { app: Record<string, string | undefined>; driver: Record<string, string | undefined> };
  const run = async (compatibilityDate: string) => {
    const { code } = await bundleHandler(join(dir, "src/index.js"), dir, { compatibilityDate });
    const body = code.replace(/^export\s*\{[^}]*\};?\s*$/m, "").replace(/^export default/m, "const __default =");
    let reads = 0;
    const env = { GREETING: "hello", CACHE: { get() {} }, OBJ: { a: 1 }, N: 1 };
    Object.defineProperty(env, "API_KEY", {
      configurable: true,
      get() {
        reads += 1;
        return "s3cret";
      },
    });
    Object.defineProperty(env, "UNSET", {
      configurable: true,
      get() {
        throw new Error("no such secret");
      },
    });
    let seen: Seen | undefined;
    Reflect.set(globalThis, "env", env);
    Reflect.set(globalThis, "__sink", (value: Seen) => {
      seen = value;
    });
    try {
      new Function(body)();
      if (seen === undefined) throw new Error("the bundle did not run");
      return { seen, reads: () => reads, env };
    } finally {
      Reflect.deleteProperty(globalThis, "env");
      Reflect.deleteProperty(globalThis, "__sink");
    }
  };
  try {
    const old = await run("2026-11-22");
    expect(Object.keys(old.seen.driver)).toEqual([]);
    const { seen: out, reads, env } = await run(PROCESS_GLOBAL_DATE);
    expect(out.app).toBe(out.driver); // one process for the whole bundle
    expect(out.app.GREETING).toBe("hello");
    // Text bindings only: not a KV namespace, not a JSON or numeric value.
    expect(Object.keys(out.app).sort()).toEqual(["API_KEY", "GREETING", "UNSET"]);
    expect(reads()).toBe(0); // a secret is still lazy
    expect(out.app.API_KEY).toBe("s3cret");
    expect(reads()).toBe(1);
    expect(out.app.UNSET).toBeUndefined(); // an unset secret reads undefined instead of throwing
    // Assigning is allowed, as in Workers, and does not change the bindings.
    out.app.GREETING = "changed";
    expect(env.GREETING).toBe("hello");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Compat sprint wave 1: an Alchemy (Rolldown) bundle is code-split, its entry exports shared helpers under short names, and the chunks import the entry back.
test("a code-split bundle's own chunks are inlined, a renamed export that collides compiles, and the check passes", async () => {
  const dir = project({
    "src/worker.js": [
      `var D = 1;`,
      `const __name = (f) => f;`,
      `class Chat {}`,
      `async function adapter() { const m = await import("./kysely-adapter-abc.js"); return m.hello(); }`,
      `var worker = { async fetch() { return new Response(await adapter() + D); } };`,
      `export { Chat as C, __name as D, Chat, worker as default };`,
    ].join("\n"),
    "src/kysely-adapter-abc.js": `import { C } from "./worker.js";\nexport const hello = () => "chunk:" + typeof C;`,
  });
  try {
    const { code } = await bundleHandler(join(dir, "src/worker.js"), dir);
    expect(code).not.toMatch(/\bimport\s*\(\s*["'`]/);
    expect(validateHttpSyncSource(code, "2026-11-25")).toEqual({ ok: true });
    const out = neutraliseExports(code)!;
    expect(out).not.toMatch(/const D\b/);
    expect(() => new Function(out)).not.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inputs lists every file the bundle read, files outside the project and node_modules included, as real paths", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sb-bundle-inputs-")));
  try {
    const files = {
      "shared/util.js": `export const util = () => "u";`,
      "unrelated/other.js": `export const other = 1;`,
      "app/node_modules/dep/package.json": `{"name":"dep","main":"index.js"}`,
      "app/node_modules/dep/index.js": `export const dep = "d";`,
      "app/src/local.js": `export const local = "l";`,
      "app/src/index.js": [
        `import { util } from "../../shared/util.js";`,
        `import { local } from "./local.js";`,
        `import { dep } from "dep";`,
        `import { join } from "node:path";`,
        `export default { fetch() { return new Response(util() + local + dep + join("a", "b")); } };`,
      ].join("\n"),
    } satisfies Record<string, string>;
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), body);
    }
    const app = join(root, "app");
    const { inputs } = await bundleHandler(join(app, "src/index.js"), app);
    expect(inputs).toEqual(
      [
        join(root, "shared/util.js"),
        join(app, "src/index.js"),
        join(app, "src/local.js"),
        join(app, "node_modules/dep/index.js"),
      ].sort(),
    );
    // Same list whatever the working directory is: Bun's metafile keys are relative to it.
    const before = process.cwd();
    process.chdir(tmpdir());
    try {
      expect((await bundleHandler(join(app, "src/index.js"), app)).inputs).toEqual(inputs);
    } finally {
      process.chdir(before);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inputs names the real file behind a symlink", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sb-bundle-inputs-")));
  try {
    mkdirSync(join(root, "shared"), { recursive: true });
    mkdirSync(join(root, "app/src"), { recursive: true });
    writeFileSync(join(root, "shared/util.js"), `export const util = "u";`);
    symlinkSync(join(root, "shared"), join(root, "app/src/shared"));
    writeFileSync(
      join(root, "app/src/index.js"),
      `import { util } from "./shared/util.js";\nexport default { fetch() { return new Response(util); } };`,
    );
    const { inputs } = await bundleHandler(join(root, "app/src/index.js"), join(root, "app"));
    expect(inputs).toContain(join(root, "shared/util.js"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
