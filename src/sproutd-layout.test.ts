import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkWranglerFile,
  splitVars,
  sproutdBuildInfo,
  sproutdModuleConfig,
  writeSproutdLayout,
  type LayoutConfig,
} from "./sproutd-layout";

const MAIN = join(import.meta.dir, "main.ts");

async function run(args: string[], env: Record<string, string> = {}, cwd?: string) {
  const p = Bun.spawn(["bun", MAIN, ...args], { stdout: "pipe", stderr: "pipe", cwd, env: { ...process.env, ...env } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

const config: LayoutConfig = {
  name: "demo",
  main: "src/index.js",
  compatibility_date: "2026-11-18",
  vars: { GREETING: "hi", COUNT: 3, FLAGS: { a: true }, EMPTY: "" },
  secrets: ["API_KEY"],
  kv_namespaces: [{ binding: "KV", id: "kv_07eda0cba339cb78383f6b8d" }, "A_KV"],
  d1_databases: ["DB"],
  durable_objects: { COUNTER: "Counter" },
  services: [{ binding: "PEER", service: "other" }],
  triggers: { crons: ["*/5 * * * *"] },
};

describe("what the build makes of the vars", () => {
  test("string vars are environment-backed, the rest stays baked", () => {
    expect(splitVars(config)).toEqual({ env: ["GREETING", "EMPTY"], baked: { COUNT: 3, FLAGS: { a: true } } });
  });
  test("the module is compiled from a config with the string vars as secret names and no baked string", () => {
    const next = sproutdModuleConfig(config);
    expect(next.secrets).toEqual(["API_KEY", "GREETING", "EMPTY"]);
    expect(JSON.stringify(next.vars)).toBe(JSON.stringify({ COUNT: 3, FLAGS: { a: true } }));
    expect(config.vars).toEqual({ GREETING: "hi", COUNT: 3, FLAGS: { a: true }, EMPTY: "" }); // the input is not changed
  });
  test("a config with no vars gets no vars key, and one with only strings bakes nothing", () => {
    const none = sproutdModuleConfig({ ...config, vars: undefined, secrets: undefined });
    expect(none.vars).toBeUndefined();
    expect(none.secrets).toBeUndefined();
    const strings = sproutdModuleConfig({ ...config, vars: { A: "1" } });
    expect(strings.vars).toBeUndefined();
    expect(strings.secrets).toEqual(["API_KEY", "A"]);
  });
});

describe("build.json", () => {
  test("names the compiled-in bindings by kind, sorted, with the var split", () => {
    expect(sproutdBuildInfo(config)).toEqual({
      schema: 1,
      name: "demo",
      compatibilityDate: "2026-11-18",
      bindings: {
        kv: ["A_KV", "KV"],
        d1: ["DB"],
        r2: [],
        queues: [],
        durableObjects: ["COUNTER"],
        services: ["PEER"],
        secrets: ["API_KEY"],
        crons: ["*/5 * * * *"],
      },
      vars: { env: ["GREETING", "EMPTY"], baked: { COUNT: 3, FLAGS: { a: true } } },
    });
  });
  test("only wrangler.json and wrangler.jsonc go into the folder, and a wrangler.toml only when a kit compiles it", () => {
    expect(checkWranglerFile("wrangler.jsonc", "wrangler")).toBeUndefined();
    expect(checkWranglerFile("wrangler.json", "wrangler")).toBeUndefined();
    expect(checkWranglerFile("wrangler.toml", "wrangler")).toContain("not wrangler.toml");
    expect(checkWranglerFile("wrangler.toml", "wrangler", true)).toBeUndefined();
    expect(checkWranglerFile("wrangler.jsonc", "wrangler", true)).toBeUndefined();
    expect(checkWranglerFile("sproutboat.jsonc", "legacy", true)).toContain(
      "rename sproutboat.jsonc to wrangler.jsonc",
    );
    expect(checkWranglerFile("sproutboat.jsonc", "legacy")).toContain("rename sproutboat.jsonc to wrangler.jsonc");
  });
});

describe("the folder", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "sproutd-layout-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("writes the module, the wrangler file as it is, and build.json; leaves the operator's secret files alone", async () => {
    const out = join(root, "dist");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, ".dev.vars"), "API_KEY=x\n");
    writeFileSync(join(out, "secrets.env"), "S=1\n");
    writeFileSync(join(out, "wrangler.json"), "{}"); // the other spelling must not shadow the one written
    const module = join(root, "m.so");
    writeFileSync(module, "module bytes");
    const text = '// my file\n{ "name": "demo", }\n';
    const written = await writeSproutdLayout({
      outDir: out,
      modulePath: module,
      wranglerText: text,
      wranglerName: "wrangler.jsonc",
      info: sproutdBuildInfo(config),
    });
    expect(written.changed).toBe(true);
    expect(readFileSync(join(out, "module.so"), "utf8")).toBe("module bytes");
    expect(readFileSync(join(out, "wrangler.jsonc"), "utf8")).toBe(text);
    expect(existsSync(join(out, "wrangler.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(out, "build.json"), "utf8")).schema).toBe(1);
    expect(readFileSync(join(out, ".dev.vars"), "utf8")).toBe("API_KEY=x\n");
    expect(readFileSync(join(out, "secrets.env"), "utf8")).toBe("S=1\n");
  });

  test("a module that has not changed is not rewritten (no new mtime for a watching serve)", async () => {
    const out = join(root, "dist");
    const before = statSync(join(out, "module.so")).mtimeMs;
    await Bun.sleep(30);
    const again = await writeSproutdLayout({
      outDir: out,
      modulePath: join(root, "m.so"),
      wranglerText: "{}",
      wranglerName: "wrangler.jsonc",
      info: sproutdBuildInfo(config),
    });
    expect(again.changed).toBe(false);
    expect(statSync(join(out, "module.so")).mtimeMs).toBe(before);
  });

  test("a changed module replaces the old one atomically and leaves no temporary file", async () => {
    const out = join(root, "dist");
    writeFileSync(join(root, "m2.so"), "other bytes");
    await writeSproutdLayout({
      outDir: out,
      modulePath: join(root, "m2.so"),
      wranglerText: "{}",
      wranglerName: "wrangler.jsonc",
      info: sproutdBuildInfo(config),
    });
    expect(readFileSync(join(out, "module.so"), "utf8")).toBe("other bytes");
    expect([...new Bun.Glob("*").scanSync({ cwd: out, dot: true })].filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});

describe("sproutboat build --target sproutd", () => {
  let root: string;
  let project: string;
  let sproutd: string;
  let generation: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "sproutd-build-"));
    project = join(root, "app");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(
      join(project, "wrangler.jsonc"),
      `// the project's own file
{
  "name": "demo-app",
  "main": "src/index.js",
  "compatibility_date": "2026-11-18",
  "vars": { "GREETING": "hi", "COUNT": 3 },
  "kv_namespaces": [{ "binding": "KV", "id": "kv_x" }],
}
`,
    );
    writeFileSync(
      join(project, "src", "index.js"),
      "export default { async fetch(request, env) { return new Response(env.GREETING); } };\n",
    );
    // A stand-in for sproutd's compile-app: it checks what it is given and writes a module.
    sproutd = join(root, "sproutd");
    mkdirSync(join(sproutd, "build"), { recursive: true });
    writeFileSync(
      join(sproutd, "build", "compile-app.ts"),
      `import { readFileSync, writeFileSync } from "node:fs";
const [generation, unit, out] = process.argv.slice(2);
const source = readFileSync(unit, "utf8");
// the unit must carry the env-backed var name as a secret binding and only the baked var
const bindings = /__sbInstallBindings\\(env, (\\{.*\\})\\);/.exec(source);
writeFileSync(out, JSON.stringify({ generation, bindings: bindings ? JSON.parse(bindings[1]) : null, env: /const env = (\\{.*\\});/.exec(source)?.[1] }));
console.log(JSON.stringify({ status: "admitted", out }));
`,
    );
    generation = join(root, "generation");
    mkdirSync(generation);
    writeFileSync(join(generation, "manifest.json"), "{}");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("compiles the module from the declared names and writes the folder serve reads", async () => {
    const out = join(root, "folder");
    const r = await run([
      "build",
      project,
      "--target",
      "sproutd",
      "--out",
      out,
      "--sproutd",
      sproutd,
      "--generation",
      generation,
    ]);
    expect(r.code, r.err + r.out).toBe(0);
    const module = JSON.parse(readFileSync(join(out, "module.so"), "utf8"));
    expect(module.bindings.secrets).toEqual(["GREETING"]); // the string var is environment-backed...
    expect(module.bindings.kv).toEqual(["KV"]);
    expect(JSON.parse(module.env)).toEqual({ COUNT: 3 }); // ...and not baked; the number is
    expect(readFileSync(join(out, "wrangler.jsonc"), "utf8")).toBe(
      readFileSync(join(project, "wrangler.jsonc"), "utf8"),
    );
    const info = JSON.parse(readFileSync(join(out, "build.json"), "utf8"));
    expect(info.vars).toEqual({ env: ["GREETING"], baked: { COUNT: 3 } });
    expect(info.bindings.kv).toEqual(["KV"]);
    expect(r.out).toMatch(/✓ compiled\s+(<0\.1 s|\d+\.\d s)/);
    expect(r.out).toContain("✓ built            demo-app for sproutd");
    expect(r.out).toContain("  run it: sproutd serve");
    expect(r.out).not.toContain("GREETING");
  }, 60_000);

  test("--verbose adds the target, folder, module, vars and bindings; -q keeps only the final built line", async () => {
    const out = join(root, "flags-out");
    const verbose = await run([
      "build",
      project,
      "--target",
      "sproutd",
      "--out",
      out,
      "--sproutd",
      sproutd,
      "--generation",
      generation,
      "--verbose",
    ]);
    expect(verbose.code, verbose.err + verbose.out).toBe(0);
    expect(verbose.err).toContain("kv_namespaces.KV");
    expect(verbose.out).toContain(`target    sproutd (module.so against ${generation})`);
    expect(verbose.out).toMatch(/folder    .*flags-out: module\.so, wrangler\.jsonc, build\.json/);
    expect(verbose.out).toContain("module    ");
    expect(verbose.out).toContain("vars      GREETING: read from wrangler.jsonc");
    expect(verbose.out).toContain("baked     COUNT: not strings");
    expect(verbose.out).toContain("bindings  kv: KV");
    expect(verbose.out).toContain("✓ built            demo-app for sproutd");
    expect(verbose.out).toContain("  run it: sproutd serve");

    const quiet = await run([
      "build",
      project,
      "--target",
      "sproutd",
      "--out",
      out,
      "--sproutd",
      sproutd,
      "--generation",
      generation,
      "-q",
    ]);
    expect(quiet.code).toBe(0);
    expect(quiet.out).toBe("✓ built            demo-app for sproutd\n");
    expect(quiet.err).toContain("kv_namespaces.KV");
    const conflict = await run([
      "build",
      project,
      "--target",
      "sproutd",
      "--out",
      out,
      "--sproutd",
      sproutd,
      "--generation",
      generation,
      "--verbose",
      "-q",
    ]);
    expect(conflict.code).toBe(2);
    expect(conflict.err).toContain("build: --verbose and -q cannot be used together");
  }, 60_000);

  test("the folder defaults to dist beside the project", async () => {
    const r = await run(["build", project, "--target", "sproutd"], {
      SPROUTBOAT_SPROUTD: sproutd,
      SPROUTBOAT_GENERATION: generation,
    });
    expect(r.code, r.err + r.out).toBe(0);
    expect(existsSync(join(project, "dist", "module.so"))).toBe(true);
    expect(existsSync(join(project, "dist", "build.json"))).toBe(true);
  }, 60_000);

  test("without a generation it says what is needed and writes nothing", async () => {
    const r = await run(["build", project, "--target", "sproutd", "--out", join(root, "nothing")], {
      SPROUTBOAT_SPROUTD: "",
      SPROUTBOAT_GENERATION: "",
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--generation");
    expect(existsSync(join(root, "nothing"))).toBe(false);
  });

  test("a failed compile writes nothing", async () => {
    const out = join(root, "failed");
    const broken = join(root, "broken-sproutd");
    mkdirSync(join(broken, "build"), { recursive: true });
    writeFileSync(
      join(broken, "build", "compile-app.ts"),
      'console.log(JSON.stringify({ status: "abi_rejected" })); process.exit(1);\n',
    );
    const r = await run([
      "build",
      project,
      "--target",
      "sproutd",
      "--out",
      out,
      "--sproutd",
      broken,
      "--generation",
      generation,
    ]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("not admitted");
    expect(existsSync(join(out, "module.so"))).toBe(false);
  }, 60_000);

  test("it refuses --env, the standalone flags, and a config serve cannot read", async () => {
    const withEnv = await run([
      "build",
      project,
      "--target",
      "sproutd",
      "--env",
      "staging",
      "--sproutd",
      sproutd,
      "--generation",
      generation,
    ]);
    expect(withEnv.code).not.toBe(0);
    expect(withEnv.err).toContain("--env");
    const standalone = await run(["build", project, "--target", "sproutd", "--standalone"]);
    expect(standalone.code).not.toBe(0);
    expect(standalone.err).toContain("--standalone");
    const toml = join(root, "toml-app");
    mkdirSync(join(toml, "src"), { recursive: true });
    writeFileSync(
      join(toml, "wrangler.toml"),
      'name = "t"\nmain = "src/index.js"\ncompatibility_date = "2026-11-18"\n',
    );
    writeFileSync(join(toml, "src", "index.js"), 'export default { async fetch() { return new Response("x"); } };\n');
    const t = await run(["build", toml, "--target", "sproutd", "--sproutd", sproutd, "--generation", generation]);
    expect(t.code).not.toBe(0);
    expect(t.err).toContain("wrangler.toml");
  }, 60_000);

  test("--out and --sproutd are refused without --target sproutd", async () => {
    const r = await run(["build", project, "--out", join(root, "x")]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--target sproutd");
  });
});
