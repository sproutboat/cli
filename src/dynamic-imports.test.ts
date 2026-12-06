import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleHandler } from "./bundle";
import {
  analyzeDynamicImports,
  describeDynamicImports,
  dynamicImportRefusal,
  expandDynamicImportSets,
} from "./dynamic-imports";

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sb-dynamic-import-"));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

const handler = (body: string) => `export default { async fetch(request) { ${body} return new Response("ok"); } };`;

test("a computed specifier is reported with the module it is in", () => {
  const code = `// src/plugins.js\naddEventListener("fetch", () => {});\nconst load = () => import(route.module);`;
  const [site] = analyzeDynamicImports(code);
  expect(site).toEqual({ module: "src/plugins.js", expression: "route.module", kind: "unknown" });
  expect(describeDynamicImports([site!])).toEqual(["src/plugins.js: import(route.module) is computed at run time"]);
});

test("a single-assignment string constant is resolved, as openauth's cfWorkers is", () => {
  const code = `// src/openauth.js\nconst cfWorkers = "cloudflare:workers";\nasync function read() { return (await import(cfWorkers)).env; }`;
  const [site] = analyzeDynamicImports(code);
  expect(site?.kind).toBe("builtin");
  expect(site?.specifier).toBe("cloudflare:workers");
  expect(describeDynamicImports([site!])).toEqual([]);
});

test("a constant naming anything else stays unresolved and is named", () => {
  const code = `const driver = "./drivers/redis.js";\nconst open = () => import(driver);`;
  const [site] = analyzeDynamicImports(code);
  expect(site?.kind).toBe("constant");
  expect(describeDynamicImports([site!])).toEqual([
    `import(driver), which is "./drivers/redis.js" is computed at run time`,
  ]);
});

test("a literal built-in and a literal missing module are told apart", () => {
  const code = `const a = () => import("cloudflare:workers");\nconst b = () => import("./missing.js");`;
  const sites = analyzeDynamicImports(code);
  expect(sites.map((site) => site.kind)).toEqual(["builtin", "literal"]);
  expect(describeDynamicImports(sites)).toEqual([]);
});

test("a reassigned identifier is not folded", () => {
  const code = `let driver = "./a.js";\ndriver = "./b.js";\nconst open = () => import(driver);`;
  const [site] = analyzeDynamicImports(code);
  expect(site?.kind).toBe("unknown");
});

test("strict refuses every unresolved site and names them", () => {
  const sites = analyzeDynamicImports(`const a = () => import(name);\nconst b = () => import("./plugins/" + n);`);
  const refusal = dynamicImportRefusal(sites);
  expect(refusal?.[0]).toBe("dynamic import() with a specifier this build cannot resolve:");
  expect(refusal?.filter((line) => line.startsWith("  import(")).length).toBe(2);
  expect(dynamicImportRefusal([])).toBeNull();
});

test("a literal directory plus a suffix becomes a switch over literal imports", () => {
  const dir = project({
    "src/plugins/a.js": `export const name = "a";`,
    "src/plugins/b.js": `export const name = "b";`,
  });
  try {
    const source = handler(
      `const key = new URL(request.url).pathname.slice(1); const m = await import("./plugins/" + key); return new Response(m.name);`,
    );
    const { code, expanded } = expandDynamicImportSets(source, {
      modulePath: join(dir, "src/index.js"),
      projectDir: dir,
    });
    expect(expanded).toBe(1);
    expect(code).toContain(`case "./plugins/a.js": return import("./plugins/a.js");`);
    expect(code).toContain(`case "./plugins/b.js": return import("./plugins/b.js");`);
    expect(code).toContain(`default: return import(__sbImportPath);`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the expansion leaves the original call as the last branch", async () => {
  const dir = project({
    "src/plugins/a.js": `export const name = "a";`,
    "src/index.js": handler(
      `const key = new URL(request.url).pathname.slice(1); const m = await import("./plugins/" + key + ".js"); return new Response(m.name);`,
    ),
  });
  try {
    const { code, dynamicImports } = await bundleHandler(join(dir, "src/index.js"), dir);
    expect(code).toContain(`"a"`);
    expect(code).toContain('case "./plugins/a.js"');
    expect(dynamicImports?.some((site) => site.kind === "unknown")).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a computed import of something that is not a directory is left alone", () => {
  const dir = project({ "src/index.js": handler(`return new Response("ok");`) });
  try {
    const source = handler(`const m = await import(packageName + "/entry.js"); return new Response(m.name);`);
    const { code, expanded } = expandDynamicImportSets(source, {
      modulePath: join(dir, "src/index.js"),
      projectDir: dir,
    });
    expect(expanded).toBe(0);
    expect(code).toBe(source);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unknown computed import still bundles, for the runtime to reject", async () => {
  const dir = project({
    "src/index.js": handler(
      `const m = await import(route.module).catch(() => ({ n: "missing" })); return new Response(m.n);`,
    ),
  });
  try {
    const { code, dynamicImports } = await bundleHandler(join(dir, "src/index.js"), dir);
    expect(dynamicImports?.map((site) => site.expression)).toEqual(["route.module"]);
    expect(code).toContain("import(route.module)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
