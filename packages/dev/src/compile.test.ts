import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASELINE_COMPATIBILITY_DATE,
  compileSprout,
  loadPrelude,
  ltoEnabled,
  optimizeLevel,
  preludePath,
  standaloneExtraCflags,
  wrapNativeFetchHandler,
} from "./compile";
import { DEPLOY_TARGET, hostTarget, validateManifest } from "@sproutboat/artifact";

test("wrap: injects prelude + env, keeps the handler body verbatim", () => {
  const out = wrapNativeFetchHandler(`export default { fetch(req) { return new Response(env.G); } };`, "/*PRELUDE*/", {
    G: "hej",
  });
  expect(out).toStartWith("/*PRELUDE*/");
  expect(out).toContain(`const env = {"G":"hej"};`);
  expect(out).toContain("return new Response(env.G);");
  // the user's default object is kept verbatim as __sbHandlers
  expect(out).toContain("const __sbHandlers = { fetch(req) { return new Response(env.G); } };");
});

test("wrap: async fetch is kept verbatim in __sbHandlers", () => {
  const out = wrapNativeFetchHandler(`export default { async fetch() { return new Response("x"); } };`, "");
  expect(out).toContain('const __sbHandlers = { async fetch() { return new Response("x"); } };');
  expect(out).toContain("fetch(request) { return __sbEntry(__sbUserHandlers, request); }");
  // #238: the handler runs in its own function scope, so its top-level names
  // (a bundled `const URL`, say) cannot replace the prelude's globals.
  expect(out).toContain("const __sbUserHandlers = (() => {");
});

test("wrap: version metadata is baked as env.<binding>, ahead of the bindings install line", () => {
  const handler = `export default { fetch() { return new Response(env.CF_VERSION_METADATA.id); } };`;
  const out = wrapNativeFetchHandler(
    handler,
    "",
    {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      binding: "CF_VERSION_METADATA",
      id: "a1b2c3",
      tag: "demo",
      timestamp: "2026-09-18T00:00:00.000Z",
    },
  );
  expect(out).toContain(
    `env["CF_VERSION_METADATA"] = {"id":"a1b2c3","tag":"demo","timestamp":"2026-09-18T00:00:00.000Z"};`,
  );
  expect(out.indexOf("const env = ")).toBeLessThan(out.indexOf('env["CF_VERSION_METADATA"]'));
});

test("wrap: no version metadata binding -> no env[...] assignment", () => {
  const out = wrapNativeFetchHandler(`export default { fetch() { return new Response("x"); } };`, "");
  expect(out).not.toContain("VersionMetadata");
  expect(out).not.toMatch(/env\[".*"\] = \{"id"/);
});

test("wrap: rejects a non-conforming handler", () => {
  expect(() => wrapNativeFetchHandler(`export default function () {}`, "")).toThrow(/default-export an object/);
});

test("wrap: no bindings -> no __sbInstallBindings line", () => {
  const out = wrapNativeFetchHandler(`export default { fetch() { return new Response("x"); } };`, "");
  expect(out).not.toContain("__sbInstallBindings");
});

test("wrap: declared bindings emit one install line after `const env`", () => {
  const out = wrapNativeFetchHandler(
    `export default { fetch() { return new Response("x"); } };`,
    "",
    { V: "1" },
    {
      kv: ["CACHE"],
      secrets: [],
      d1: [],
      r2: [],
      queues: [],
      analytics: [],
      do: [],
      services: [],
      crons: [],
      ratelimiters: [],
      assets: "",
    },
  );
  expect(out).toContain(
    `const env = {"V":"1"};\nglobalThis.env = env;\n__sbSetEnv(env);\n__sbInstallFetch();\n__sbInstallBindings(env, {"kv":["CACHE"]`,
  );
  expect(out).toContain(`fetch(request) { return __sbEntry(__sbUserHandlers, request); }`);
  expect(out).toContain(`const __sbHandlers = { fetch() { return new Response("x"); } };`);
});

test("wrap: an assets binding alone triggers the install line", () => {
  const out = wrapNativeFetchHandler(
    `export default { fetch() { return new Response("x"); } };`,
    "",
    {},
    {
      kv: [],
      secrets: [],
      d1: [],
      r2: [],
      queues: [],
      analytics: [],
      do: [],
      services: [],
      crons: [],
      ratelimiters: [],
      assets: "ASSETS",
    },
  );
  expect(out).toContain(`__sbInstallBindings(env, {"kv":[]`);
  expect(out).toContain(`"assets":"ASSETS"`);
});

test("wrap: Durable Object classes are neutralised and registered", () => {
  const out = wrapNativeFetchHandler(
    `export class Counter { fetch() { return new Response("1"); } }\nexport default { fetch() { return new Response("x"); } };`,
    "",
    {},
    {
      kv: [],
      secrets: [],
      d1: [],
      r2: [],
      queues: [],
      analytics: [],
      do: [{ binding: "COUNTER", className: "Counter" }],
      services: [],
      crons: [],
      ratelimiters: [],
      assets: "",
    },
  );
  expect(out).toContain(`\nclass Counter { fetch()`);
  expect(out).toContain(`__sbRegisterDO({ Counter: Counter });`);
});

test("prelude: crypto is CSPRNG-backed, no Math.random downgrade", async () => {
  const prelude = await Bun.file(preludePath).text();
  // the OS entropy path is wired end to end
  expect(prelude).toContain("static int sb_os_random(");
  expect(prelude).toContain('open("/dev/urandom"');
  expect(prelude).toContain("function __sbRandomBytes(");
  expect(prelude).toContain("__sbRandomBytes(String(n))");
  // and the insecure fallback is gone (issue #54)
  expect(prelude).not.toContain("Math.random");
});

/**
 * #62 — a `--target host` artifact runs on the machine that built it and
 * nowhere else. Nothing stops it reaching `deploy` except the manifest target,
 * so that rejection is the whole safety property.
 */
test("manifest: a host-target artifact is rejected as undeployable", () => {
  const digest = `sha256:${"a".repeat(64)}` as const;
  const base = {
    schemaVersion: 2,
    project: "hello",
    runtime: "native-fetch",
    capabilityProfile: "http-sync-v0",
    porfforVersion: "alpha-10",
    esbuildVersion: "0.28.2",
    buildImage: "stamp",
    sourceHash: digest,
    binaryHash: digest,
    binarySize: 42,
    builtAt: "2026-08-26T00:00:00.000Z",
  };
  expect(validateManifest({ ...base, target: DEPLOY_TARGET }).ok).toBe(true);

  const host = validateManifest({ ...base, target: "arm64-darwin" });
  expect(host.ok).toBe(false);
  if (host.ok) throw new Error("unreachable");
  expect(host.errors.join(" ")).toContain("arm64-darwin");
  expect(host.errors.join(" ")).toContain("--target host");
});

test("hostTarget names this machine, and is never the deploy target", () => {
  expect(hostTarget()).toBe(`${process.arch}-${process.platform}`);
  expect(hostTarget()).not.toBe(DEPLOY_TARGET);
});

test("wrap: bakes the compatibility date, defaulting to the baseline", () => {
  const handler = `export default { fetch() { return new Response("x"); } };`;
  const pinned = wrapNativeFetchHandler(handler, "", {}, undefined, undefined, "2026-11-02");
  expect(pinned).toContain(`globalThis.__sbCompat = "2026-11-02";`);
  // An artifact built without one keeps the semantics of the baseline day,
  // which is what an old manifest with no compatibilityDate means.
  expect(wrapNativeFetchHandler(handler, "")).toContain(`globalThis.__sbCompat = "${BASELINE_COMPATIBILITY_DATE}";`);
});

test("manifest: compatibilityDate is optional, and validated when present", () => {
  // Historical artifact: rollback must still accept one built before this field existed.
  const base = {
    schemaVersion: 2,
    project: "hello",
    target: DEPLOY_TARGET,
    runtime: "native-fetch",
    capabilityProfile: "http-sync-v0",
    porfforVersion: "alpha-4",
    esbuildVersion: "0.28.2",
    buildImage: "zig-musl/0.16.0",
    sourceHash: `sha256:${"a".repeat(64)}`,
    binaryHash: `sha256:${"b".repeat(64)}`,
    binarySize: 420_000,
    builtAt: new Date().toISOString(),
  };
  // An artifact from before the field existed stays deployable — this is the
  // case that must never regress, or rollback stops working.
  const old = validateManifest(base);
  expect(old.ok).toBe(true);
  if (old.ok) expect(old.value.compatibilityDate).toBeUndefined();

  const dated = validateManifest({ ...base, compatibilityDate: "2026-11-02" });
  expect(dated.ok).toBe(true);
  if (dated.ok) expect(dated.value.compatibilityDate).toBe("2026-11-02");

  const bad = validateManifest({ ...base, compatibilityDate: "Nov 2 2026" });
  expect(bad.ok).toBe(false);
  if (!bad.ok) expect(bad.errors).toContain("compatibilityDate must be YYYY-MM-DD");
});

// -O0 roughly triples build speed (8.4s -> 2.9s for examples/hello) and grows
// the binary by about half, so it is for `dev` only. The risk worth pinning is
// that it never reaches something a user could ship.
test("optimizeLevel: dev host builds take -O0", () => {
  expect(optimizeLevel("dev", "host")).toBe(0);
});

test("optimizeLevel: a deployable build is never -O0", () => {
  // The deploy targets, however they are asked for.
  for (const target of ["linux-x86_64", "linux-arm64", undefined] as const)
    for (const optimize of ["dev", "release", undefined] as const) expect(optimizeLevel(optimize, target)).toBe(3);
  // And a host build that did not ask for the fast path.
  expect(optimizeLevel("release", "host")).toBe(3);
  expect(optimizeLevel(undefined, "host")).toBe(3);
});

test("standaloneExtraCflags: host dev builds disable Zig's -O0 UBSan (#328)", () => {
  expect(standaloneExtraCflags({ optimize: "dev", target: "host" })).toEqual(["-fno-sanitize=undefined"]);
  expect(standaloneExtraCflags({ optimize: "dev", target: "host", extraCflags: ["-I", "/inc"] })).toEqual([
    "-I",
    "/inc",
    "-fno-sanitize=undefined",
  ]);
  expect(standaloneExtraCflags({ optimize: "release", target: "host" })).toBeUndefined();
  expect(standaloneExtraCflags({ target: "host" })).toBeUndefined();
  expect(standaloneExtraCflags({ optimize: "dev", target: "linux-x86_64" })).toBeUndefined();
  expect(standaloneExtraCflags({ optimize: "dev", target: "linux-x86_64", extraCflags: ["-I", "/inc"] })).toEqual([
    "-I",
    "/inc",
  ]);
});

test("prunePorfforBuilds drops build dirs unused for a week and keeps recent ones", async () => {
  const { mkdtemp, mkdir: mk, writeFile: wf, utimes, readdir: rd, rm: rmd } = await import("node:fs/promises");
  const { prunePorfforBuilds } = await import("./compile");
  const root = await mkdtemp(join(tmpdir(), "sb-porffor-builds-"));
  try {
    const now = Date.now();
    for (const [name, ageDays] of [
      ["old", 9],
      ["recent", 1],
    ] as const) {
      await mk(join(root, name));
      await wf(join(root, name, "flags"), "cc");
      const t = (now - ageDays * 86_400_000) / 1000;
      await utimes(join(root, name, "flags"), t, t);
    }
    expect(await prunePorfforBuilds(root, now)).toBe(1);
    expect(await rd(root)).toEqual(["recent"]);
    expect(await prunePorfforBuilds(join(root, "missing"), now)).toBe(0);
  } finally {
    await rmd(root, { recursive: true, force: true });
  }
});

test("prunePorfforBuilds keeps only the most recently used dirs past the cap", async () => {
  const { mkdtemp, mkdir: mk, writeFile: wf, utimes, readdir: rd, rm: rmd } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { prunePorfforBuilds } = await import("./compile");
  const root = await mkdtemp(join(tmpdir(), "sb-porffor-builds-"));
  try {
    const now = Date.now();
    for (const [name, ageHours] of [
      ["newest", 1],
      ["middle", 2],
      ["oldest", 3],
    ] as const) {
      await mk(join(root, name));
      await wf(join(root, name, "flags"), "cc");
      const t = (now - ageHours * 3_600_000) / 1000;
      await utimes(join(root, name, "flags"), t, t);
    }
    expect(await prunePorfforBuilds(root, now, 2)).toBe(1);
    expect((await rd(root)).sort()).toEqual(["middle", "newest"]);
  } finally {
    await rmd(root, { recursive: true, force: true });
  }
});

test("compileSprout emitOnly writes the wrapped module and compiles nothing", async () => {
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "sb-emit-only-"));
  try {
    const source = `export default { fetch() { return new Response("x"); } };`;
    const generatedPath = join(dir, "units/sprout.generated.js");
    const outPath = join(dir, "dist/sprout");
    await compileSprout({
      sourcePath: join(dir, "missing.js"),
      source,
      generatedPath,
      outPath,
      vars: {},
      emitOnly: true,
    });
    expect(await readFile(generatedPath, "utf8")).toBe(wrapNativeFetchHandler(source, await loadPrelude("broker"), {}));
    // Neither the binary nor its directory: the native compile never started.
    expect(await Bun.file(outPath).exists()).toBe(false);
    expect(await Bun.file(join(dir, "dist")).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compileSprout emitOnly still rejects a handler without a default export", async () => {
  await expect(
    compileSprout({
      sourcePath: "/does/not/exist.js",
      source: "export function fetch() {}",
      generatedPath: "/tmp/sb-emit-only-never/sprout.generated.js",
      outPath: "/tmp/sb-emit-only-never/sprout",
      vars: {},
      emitOnly: true,
    }),
  ).rejects.toThrow(/default-export an object/);
});

test("ltoEnabled: on by default, off for a host dev build or lto:false, SPROUTBOAT_FLTO wins", () => {
  const saved = process.env.SPROUTBOAT_FLTO;
  delete process.env.SPROUTBOAT_FLTO;
  try {
    expect(ltoEnabled({})).toBe(true);
    expect(ltoEnabled({ optimize: "release", target: "host" })).toBe(true);
    expect(ltoEnabled({ optimize: "dev", target: "host" })).toBe(false);
    expect(ltoEnabled({ optimize: "dev", target: "linux-x86_64" })).toBe(true);
    expect(ltoEnabled({ lto: false })).toBe(false);
    expect(ltoEnabled({ lto: false, target: "linux-x86_64", optimize: "release" })).toBe(false);
    expect(ltoEnabled({ lto: true, optimize: "dev", target: "host" })).toBe(true);
    process.env.SPROUTBOAT_FLTO = "1";
    expect(ltoEnabled({ lto: false })).toBe(true);
    process.env.SPROUTBOAT_FLTO = "0";
    expect(ltoEnabled({ lto: true })).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.SPROUTBOAT_FLTO;
    else process.env.SPROUTBOAT_FLTO = saved;
  }
});
