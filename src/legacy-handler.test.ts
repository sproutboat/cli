import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalEnvUses, legacyHandlerWarning, scanForGlobalEnv, stripNonCode } from "./legacy-handler";

const LEGACY_STYLE = `
export class Counter { constructor(state, env) { this.state = state; this.env = env; } fetch() { return new Response("x"); } }
function live() {
  let probe = env.LIVE.get("probe");
  if (!probe) { probe = "p"; env.LIVE.put("probe", probe); }
  const stub = env.COUNTER.get(env.COUNTER.idFromName("global"));
  return JSON.parse(stub.fetch(new Request("https://counter/hit")).text());
}
export default { fetch(request) { return Response.json(live()); } };
`;

const WORKERS_STYLE = `
export default {
  async fetch(request, env, ctx) {
    const probe = await env.LIVE.get("probe");
    ctx.waitUntil(env.LIVE.put("seen", "1"));
    return Response.json({ probe });
  },
};
`;

describe("globalEnvUses", () => {
  test("a free env read as env.X is found, with the binding names", () => {
    expect(globalEnvUses(LEGACY_STYLE).sort()).toEqual(["COUNTER", "LIVE"]);
    expect(globalEnvUses("export default { fetch() { return new Response(env?.GREETING); } };")).toEqual(["GREETING"]);
    expect(globalEnvUses('export default { fetch() { return new Response(env["A"]); } };')).toEqual([]);
  });

  test("the Workers style is clean: env as an argument, in any position, with or without types", () => {
    expect(globalEnvUses(WORKERS_STYLE)).toEqual([]);
    expect(
      globalEnvUses(
        "export default { fetch(request: Request, env: Env) { return new Response(env.A); } } satisfies ExportedHandler<Env>;",
      ),
    ).toEqual([]);
    expect(
      globalEnvUses("const handler = (request, env) => env.A.get('x'); export default { fetch: handler };"),
    ).toEqual([]);
    expect(globalEnvUses("export default { fetch: async (req, { env }) => env.A };")).toEqual([]);
    expect(
      globalEnvUses("export async function scheduled(controller, env, ctx) { await env.KV.put('a', 'b'); }"),
    ).toEqual([]);
  });

  test("an env that is imported, declared or destructured is not a global, even when a function elsewhere reads env.X", () => {
    expect(
      globalEnvUses(
        'import { env } from "cloudflare:workers"; export default { fetch() { return new Response(env.A); } };',
      ),
    ).toEqual([]);
    expect(
      globalEnvUses('import * as env from "./env.js"; export default { fetch() { return new Response(env.A); } };'),
    ).toEqual([]);
    expect(globalEnvUses("const env = { A: 1 }; export default { fetch() { return new Response(env.A); } };")).toEqual(
      [],
    );
    expect(globalEnvUses("const { env } = await import('cloudflare:workers'); export const a = env.A;")).toEqual([]);
    expect(
      globalEnvUses(
        "function use(env) { return env.A; } export default { fetch(r, e) { return new Response(use(e)); } };",
      ),
    ).toEqual([]);
    expect(
      globalEnvUses(
        "export default { fetch(r, e) { return new Response(typeof env === 'undefined' ? env.A : 'x'); } };",
      ),
    ).toEqual([]);
  });

  test("the word env in properties, strings, comments, templates and regex literals is not a read", () => {
    const text = `
      // env.IGNORED is a comment
      /* env.ALSO_IGNORED */
      const a = "env.STRING";
      const b = 'env.OTHER';
      const c = this.env.PROP + process.env.NODE_ENV + globalThis.env;
      const d = /env\\.RE/.test(c);
      const e = \`env.TEMPLATE text\`;
      export default { fetch() { return new Response("ok"); } };
    `;
    expect(globalEnvUses(text)).toEqual([]);
    expect(globalEnvUses("export default { fetch() { return new Response(`hello ${env.NAME}`); } };")).toEqual([
      "NAME",
    ]);
    expect(globalEnvUses("const x = a / env.B / 2;")).toEqual(["B"]);
  });

  test("stripNonCode keeps code positions and drops literals", () => {
    const code = stripNonCode('const a = "x/*"; /* y */ const b = `${1 + 2} text ${env.C}`; // end\nconst d = 1;');
    expect(code).toContain("env.C");
    expect(code).toContain("const d = 1;");
    expect(code).not.toContain("text");
    expect(code).not.toContain("end");
  });
});

describe("the warning", () => {
  test("names the file, the bindings and both ways out", () => {
    const lines = legacyHandlerWarning({ file: "src/index.js", bindings: ["A", "B", "C", "D", "E"] }, "wrangler.jsonc");
    const text = lines.join("\n");
    expect(text).toContain("src/index.js reads `env` as a global (env.A, env.B, env.C, env.D, ...)");
    expect(text).toContain("wrangler.jsonc runs Workers semantics");
    expect(text).toContain("--config sproutboat.jsonc");
  });
});

describe("scanForGlobalEnv follows relative imports", () => {
  test("a global env in an imported module is found; Workers code with a node_modules package is not", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-legacy-"));
    try {
      mkdirSync(join(dir, "src"));
      mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "dep", "index.js"), "export const x = () => env.FROM_DEP.get('a');");
      writeFileSync(
        join(dir, "src", "index.js"),
        'import { live } from "./live.js"; import "dep"; export default { fetch(request, env) { return live(env); } };',
      );
      writeFileSync(join(dir, "src", "live.js"), "export const live = (e) => e.A.get('a');");
      expect(scanForGlobalEnv(join(dir, "src", "index.js"), dir)).toBeUndefined();
      writeFileSync(join(dir, "src", "live.js"), "export const live = () => env.LIVE.get('a');");
      expect(scanForGlobalEnv(join(dir, "src", "index.js"), dir)).toEqual({
        file: join("src", "live.js"),
        bindings: ["LIVE"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function check(dir: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "check", dir], {
    env: { ...process.env, SPROUTBOAT_NO_UPDATE_CHECK: "1", NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

describe("sproutboat check", () => {
  const project = (file: string, config: string, handler: string) => {
    const dir = mkdtempSync(join(tmpdir(), "sb-legacy-check-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, file), config);
    writeFileSync(join(dir, "src", "index.js"), handler);
    return dir;
  };
  const wrangler =
    '{ "name": "legacy-probe", "main": "src/index.js", "compatibility_date": "2026-11-22", "kv_namespaces": [{ "binding": "LIVE" }] }';
  const legacy =
    '{ "name": "legacy-probe", "main": "src/index.js", "compatibility_date": "2026-11-18", "kv_namespaces": ["LIVE"] }';

  test("wrangler.jsonc with a legacy-style handler warns loudly and still passes; the same handler under sproutboat.jsonc and a Workers-style handler do not warn", async () => {
    const dirs: string[] = [];
    try {
      const rename = project(
        "wrangler.jsonc",
        wrangler,
        LEGACY_STYLE.replace("export class Counter", "export class Unused").replace(/env\.COUNTER[^;]*;/, '"{}";'),
      );
      dirs.push(rename);
      const warned = await check(rename);
      expect(warned.code).toBe(0);
      expect(warned.stdout).toContain("check passed");
      expect(warned.stderr).toContain("src/index.js reads `env` as a global (env.LIVE)");
      expect(warned.stderr).toContain("wrangler.jsonc runs Workers semantics");

      const clean = project("wrangler.jsonc", wrangler, WORKERS_STYLE);
      dirs.push(clean);
      const quiet = await check(clean);
      expect(quiet.code).toBe(0);
      expect(quiet.stderr).not.toContain("as a global");

      const old = project(
        "sproutboat.jsonc",
        legacy,
        "export default { fetch() { const v = env.LIVE.get('a'); return new Response(v || 'none'); } };",
      );
      dirs.push(old);
      const legacyRun = await check(old);
      expect(legacyRun.code).toBe(0);
      expect(legacyRun.stderr).not.toContain("as a global");
    } finally {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
