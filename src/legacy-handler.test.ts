import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  globalEnvUses,
  legacyHandlerRefusal,
  legacyHandlerWarning,
  scanForGlobalEnv,
  stripNonCode,
} from "./legacy-handler";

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

describe("the refusal", () => {
  test("says what is wrong, how to fix it, where the docs are and how to get past a false positive", () => {
    const text = legacyHandlerRefusal({ file: "src/index.js", bindings: ["A", "B"] }, "wrangler.jsonc").join("\n");
    expect(text).toContain("src/index.js reads `env` as a global (env.A, env.B)");
    expect(text).toContain("wrangler.jsonc runs Workers semantics");
    expect(text).toContain("take env as the handler's second argument");
    expect(text).toContain("await every binding call");
    expect(text).toContain("https://sproutboat.com/docs/concepts/handler");
    expect(text).toContain("--allow-legacy-env");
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

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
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

const check = (dir: string, ...flags: string[]) => run(["check", dir, ...flags]);

describe("sproutboat check and deploy", () => {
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
  const legacyStyleHandler = LEGACY_STYLE.replace("export class Counter", "export class Unused").replace(
    /env\.COUNTER[^;]*;/,
    '"{}";',
  );

  test("check: a wrangler.jsonc with a legacy-style handler is an error; the Workers style and a sproutboat.jsonc are not", async () => {
    const dirs: string[] = [];
    try {
      const rename = project("wrangler.jsonc", wrangler, legacyStyleHandler);
      dirs.push(rename);
      const refused = await check(rename);
      expect(refused.code).toBe(1);
      expect(refused.stdout).not.toContain("check passed");
      expect(refused.stderr).toContain("src/index.js reads `env` as a global (env.LIVE)");
      expect(refused.stderr).toContain("wrangler.jsonc runs Workers semantics");
      expect(refused.stderr).toContain("take env as the handler's second argument");
      expect(refused.stderr).toContain("https://sproutboat.com/docs/concepts/handler");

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

  test("--allow-legacy-env turns the error back into a warning, with the flag before or after the directory", async () => {
    const dir = project("wrangler.jsonc", wrangler, legacyStyleHandler);
    try {
      for (const args of [
        ["check", dir, "--allow-legacy-env"],
        ["check", "--allow-legacy-env", dir],
      ]) {
        const allowed = await run(args);
        expect(allowed.code).toBe(0);
        expect(allowed.stdout).toContain("check passed");
        expect(allowed.stderr).toContain("src/index.js reads `env` as a global (env.LIVE)");
        expect(allowed.stderr).not.toContain("Deploying it would fail");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("deploy refuses before logging in, provisioning or building; the flag lets it past the check", async () => {
    const dir = project("wrangler.jsonc", wrangler, legacyStyleHandler);
    try {
      const refused = await run(["deploy", dir, "--dry-run", "--api-url", "http://127.0.0.1:9"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("src/index.js reads `env` as a global (env.LIVE)");
      expect(refused.stderr).toContain("Deploying it would fail on every request");
      expect(refused.stderr).toContain("--allow-legacy-env");
      expect(refused.stdout).not.toContain("deploying");

      const allowed = await run(["deploy", dir, "--dry-run", "--allow-legacy-env", "--api-url", "http://127.0.0.1:9"]);
      expect(allowed.stderr).not.toContain("Deploying it would fail");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("build and dev still only warn", async () => {
    const dir = project("wrangler.jsonc", wrangler, legacyStyleHandler);
    try {
      const built = await run(["build", dir, "--emit-only"]);
      expect(built.stderr).toContain("reads `env` as a global");
      expect(built.stderr).not.toContain("Deploying it would fail");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
