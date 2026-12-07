import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileModule } from "./cloud-deploy";
import {
  MODULE_FILE,
  MODULE_RECORD,
  moduleInputDigest,
  recordModule,
  recordBuiltModule,
  reusableModule,
  type ModuleDigestInput,
} from "./module-cache";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

/** A stub compile-app: counts its runs beside OUT and writes a different module each time, so a reuse is visible. */
const STUB = `import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const out = process.argv[4];
// a test can ask for the unit to be rewritten while the compile runs (an overlapping save)
if (existsSync(out + ".rewrite")) { writeFileSync(process.argv[3], readFileSync(out + ".rewrite", "utf8")); rmSync(out + ".rewrite"); }
let runs = 0;
try { runs = Number(readFileSync(out + ".runs", "utf8")); } catch {}
writeFileSync(out + ".runs", String(runs + 1));
writeFileSync(out, "module-bytes-" + runs);
`;

type Fixture = {
  sproutd: string;
  generation: string;
  unit: string;
  out: string;
  cacheDir: string;
  input: ModuleDigestInput;
};

/** A generation and a sproutd checkout with the files the digest reads, small enough to hash in a test. */
function fixture(): Fixture {
  const work = mkdtempSync(join(tmpdir(), "module-cache-"));
  roots.push(work);
  const sproutd = join(work, "sproutd");
  const generation = join(work, "generation");
  const unit = join(work, "sprout.generated.js");
  const files = {
    [join(sproutd, "build/compile-app.ts")]: STUB,
    [join(sproutd, "build/deps.ts")]: "// fixture",
    [join(sproutd, "build/link-app.ts")]: "// fixture",
    [join(sproutd, "build/split-unit.ts")]: "// fixture",
    [join(sproutd, "build/a21/compile-app.ts")]: "// fixture",
    [join(sproutd, "build/a21/build-dynamic-apps.ts")]: "// fixture",
    [join(sproutd, "vendor/toolchain/a21/compile/index.ts")]: "// fixture",
    [join(sproutd, "vendor/toolchain/a21/compile/scan.ts")]: "// fixture",
    [join(generation, "manifest.json")]: JSON.stringify({ channel: "alpha-26", abi: "abc" }),
    [join(generation, "app-0/shared-prelude.js")]: "// prelude",
    [join(generation, "app-0/anchor-ns.js")]: "// anchor",
    [join(generation, "app-0/app.js")]: "// app",
    [join(generation, "app-0/worker.js")]: "// worker",
    [join(generation, "app-0/metadata.json")]: JSON.stringify({ appUnit: "worker.js.1.c" }),
    [join(generation, "compiler/compiler/render.js")]: "// render",
    [join(generation, "compiler/runtime/index.js")]: "// runtime",
    [unit]: "// emitted unit",
  } satisfies Record<string, string>;
  for (const [path, text] of Object.entries(files)) write(path, text);
  const input: ModuleDigestInput = {
    cliVersion: "1.0.0",
    project: "hello",
    unit,
    target: { kind: "checkout", sproutd, generation },
    splitKb: "1024",
    bun: { path: "/usr/bin/bun", version: "1.3.0" },
    env: {},
  };
  return { sproutd, generation, unit, out: join(work, "out.so"), cacheDir: join(work, "dist"), input };
}

const runs = (out: string): number => {
  const path = `${out}.runs`;
  return existsSync(path) ? Number(readFileSync(path, "utf8")) : 0;
};

describe("the module input digest", () => {
  test("is stable for the same inputs and covers every one of them", () => {
    const { input, unit, generation, sproutd } = fixture();
    const base = moduleInputDigest(input);
    expect(moduleInputDigest(input)).toBe(base);

    write(unit, "// an edited unit");
    expect(moduleInputDigest(input)).not.toBe(base);
    write(unit, "// emitted unit");

    write(join(generation, "manifest.json"), JSON.stringify({ channel: "alpha-26", abi: "def" }));
    expect(moduleInputDigest(input)).not.toBe(base);

    write(join(generation, "app-0/metadata.json"), JSON.stringify({ appUnit: "worker.js.2.c" }));
    expect(moduleInputDigest(input)).not.toBe(base);

    write(join(generation, "compiler/compiler/render.js"), "// a new renderer");
    expect(moduleInputDigest(input)).not.toBe(base);

    write(join(generation, "compiler/runtime/index.js"), "// a new runtime");
    expect(moduleInputDigest(input)).not.toBe(base);

    write(join(sproutd, "build/link-app.ts"), "// a new linker");
    expect(moduleInputDigest(input)).not.toBe(base);

    write(join(sproutd, "vendor/toolchain/a21/compile/scan.ts"), "// a new scanner");
    expect(moduleInputDigest(input)).not.toBe(base);

    expect(moduleInputDigest({ ...input, splitKb: "0" })).not.toBe(base);
    expect(moduleInputDigest({ ...input, cliVersion: "1.0.1" })).not.toBe(base);
    expect(moduleInputDigest({ ...input, project: "other" })).not.toBe(base);
    expect(moduleInputDigest({ ...input, env: { SPROUTD_BUN: "/opt/bun" } })).not.toBe(base);
  });

  test("hashes every SPROUTD_* setting except the ones that cannot change bytes (review 183)", () => {
    const { input } = fixture();
    const base = moduleInputDigest({ ...input, env: {} });
    expect(moduleInputDigest({ ...input, env: { SPROUTD_TARGET: "aarch64-linux-gnu.2.31" } })).not.toBe(base);
    expect(moduleInputDigest({ ...input, env: { SPROUTD_TARGET: "aarch64-linux-gnu.2.31" } })).not.toBe(
      moduleInputDigest({ ...input, env: { SPROUTD_TARGET: "x86_64-linux-gnu.2.31" } }),
    );
    expect(moduleInputDigest({ ...input, env: { SPROUTD_PORFFOR_PATCHED_TARBALL: "/tmp/porffor.tgz" } })).not.toBe(
      base,
    );
    // Deny by omission: a setting added to build/ later is hashed without anyone remembering to list it.
    expect(moduleInputDigest({ ...input, env: { SPROUTD_SOMETHING_ADDED_LATER: "1" } })).not.toBe(base);
    for (const name of ["SPROUTD_LINK_JOBS", "SPROUTD_LINK_SPLIT_STRICT", "SPROUTD_COMPAT_TIMEOUT_S", "SPROUTD_CACHE"])
      expect(moduleInputDigest({ ...input, env: { [name]: "7" } })).toBe(base);
    expect(moduleInputDigest({ ...input, env: { PATH: "/nowhere" } })).toBe(base);
  });

  test("throws when an input cannot be read, so the caller rebuilds", () => {
    const { input, generation } = fixture();
    rmSync(join(generation, "app-0/worker.js"));
    expect(() => moduleInputDigest(input)).toThrow();
  });
});

describe("the module input digest for a kit build", () => {
  /** A kit as the release ships it: a manifest with a sha256 per file, the files themselves, and a wrangler to read. */
  function kitFixture() {
    const work = mkdtempSync(join(tmpdir(), "module-cache-kit-"));
    roots.push(work);
    const kit = join(work, "sproutd-kit-2026.12.22");
    write(join(kit, "compile"), "// the kit's compile\n");
    write(join(kit, "manifest.json"), JSON.stringify({ version: "2026.12.22", files: { compile: "a".repeat(64) } }));
    const unit = join(work, "sprout.generated.js");
    write(unit, "// emitted unit");
    const wrangler = join(work, "wrangler.jsonc");
    write(wrangler, '{ "name": "hello" }');
    const input: ModuleDigestInput = {
      cliVersion: "1.0.0",
      project: "hello",
      unit,
      target: { kind: "kit", version: "2026.12.22", dir: kit },
      files: { wrangler },
      splitKb: "1024",
      bun: { path: "/usr/bin/bun", version: "1.3.0" },
      env: {},
    };
    return { kit, wrangler, input };
  }

  test("covers the kit version, the kit's own files and the wrangler file the kit reads", () => {
    const { kit, wrangler, input } = kitFixture();
    const base = moduleInputDigest(input);
    expect(moduleInputDigest(input)).toBe(base);

    // Another kit of the same version, a rebuilt one, and a config change are all new compilers or inputs.
    expect(moduleInputDigest({ ...input, target: { kind: "kit", version: "2026.12.23", dir: kit } })).not.toBe(base);
    write(wrangler, '{ "name": "hello", "vars": { "A": "b" } }');
    expect(moduleInputDigest(input)).not.toBe(base);
    write(wrangler, '{ "name": "hello" }');
    expect(moduleInputDigest(input)).toBe(base);

    write(join(kit, "compile"), "// a rebuilt kit of the same version\n");
    expect(moduleInputDigest(input)).not.toBe(base);
    rmSync(join(kit, "compile"));
    expect(() => moduleInputDigest(input)).toThrow();
  });

  test("hashes the whole directory of a kit that lists no files", () => {
    const { kit, input } = kitFixture();
    write(join(kit, "manifest.json"), JSON.stringify({ version: "2026.12.22" }));
    const base = moduleInputDigest(input);
    write(join(kit, "notes.txt"), "// another file in the kit\n");
    expect(moduleInputDigest(input)).not.toBe(base);
  });
});

describe("the reuse record beside the build", () => {
  test("reuses an intact module only for its own digest", () => {
    const { out, cacheDir, input } = fixture();
    write(out, "module bytes");
    const digest = moduleInputDigest(input);
    recordModule(cacheDir, digest, out, "1.0.0");
    copyFileSync(out, join(cacheDir, MODULE_FILE));

    expect(reusableModule(cacheDir, digest)).toBe(join(cacheDir, MODULE_FILE));
    expect(reusableModule(cacheDir, "another digest")).toBeUndefined();
    write(join(cacheDir, MODULE_FILE), "an edited module");
    expect(reusableModule(cacheDir, digest)).toBeUndefined();
  });

  test("records nothing when the module cannot be read", () => {
    const { cacheDir, input } = fixture();
    recordModule(cacheDir, moduleInputDigest(input), join(cacheDir, "missing.so"), "1.0.0");
    expect(existsSync(join(cacheDir, MODULE_RECORD))).toBe(false);
  });

  test("records the module the build measured, not the file found there afterwards (review 183)", () => {
    const { out, cacheDir, input } = fixture();
    const digest = moduleInputDigest(input);
    const ours = "a module this build wrote\n";
    write(out, ours);
    // Another build into the same folder replaced the module with one of the same size before this one records.
    write(out, `${"b".repeat(ours.length - 1)}\n`);
    expect(readFileSync(out).byteLength).toBe(ours.length);
    recordBuiltModule(cacheDir, digest, { path: out, sha256: sha256(ours), bytes: ours.length }, "1.0.0");
    const record = JSON.parse(readFileSync(join(cacheDir, MODULE_RECORD), "utf8"));
    expect(record).toMatchObject({ digest, sha256: sha256(ours), bytes: ours.length });
    // The reuse check hashes the file, so the other module is never served under this digest.
    copyFileSync(out, join(cacheDir, MODULE_FILE));
    expect(reusableModule(cacheDir, digest)).toBeUndefined();
  });

  test("records nothing when the module on disk is not the one the build wrote", () => {
    const { out, cacheDir, input } = fixture();
    write(out, "a shorter module\n");
    recordBuiltModule(cacheDir, moduleInputDigest(input), { path: out, sha256: "b".repeat(64), bytes: 9_999 }, "1.0.0");
    expect(existsSync(join(cacheDir, MODULE_RECORD))).toBe(false);
  });
});

describe("compileModule with a build folder", () => {
  const compile = (f: Fixture, extra: Partial<Parameters<typeof compileModule>[0]> = {}) =>
    compileModule({
      project: "hello",
      emit: async () => f.unit,
      sproutd: f.sproutd,
      generation: f.generation,
      out: f.out,
      bun: process.execPath,
      cacheDir: f.cacheDir,
      ...extra,
    });

  /** The layout step: the module the compile wrote becomes the one in the build folder. */
  const settle = (f: Fixture) => copyFileSync(f.out, join(f.cacheDir, MODULE_FILE));

  test("compiles once, then reuses the module while the inputs are identical", async () => {
    const f = fixture();
    const first = await compile(f);
    expect(first.reused).toBe(false);
    expect(existsSync(join(f.cacheDir, MODULE_RECORD))).toBe(true);
    settle(f);
    const second = await compile(f);
    expect(second).toEqual({ modulePath: join(f.cacheDir, MODULE_FILE), reused: true });
    expect(runs(f.out)).toBe(1);
  });

  test("rebuilds when the module is missing or altered, then reuses it again", async () => {
    const f = fixture();
    await compile(f);
    settle(f);

    rmSync(join(f.cacheDir, MODULE_FILE));
    expect((await compile(f)).reused).toBe(false);
    settle(f);

    write(join(f.cacheDir, MODULE_FILE), "an edited module");
    expect((await compile(f)).reused).toBe(false);
    settle(f);

    expect((await compile(f)).reused).toBe(true);
    expect(runs(f.out)).toBe(3);
  });

  test("rebuilds on an input change, and not when only the link jobs change", async () => {
    const f = fixture();
    await compile(f);
    settle(f);
    expect((await compile(f)).reused).toBe(true);

    write(f.unit, "// an edited unit");
    expect((await compile(f)).reused).toBe(false);
    settle(f);

    write(join(f.generation, "manifest.json"), JSON.stringify({ channel: "alpha-26", abi: "new" }));
    expect((await compile(f)).reused).toBe(false);
    settle(f);

    const saved = { split: process.env.SPROUTD_LINK_SPLIT_KB, jobs: process.env.SPROUTD_LINK_JOBS };
    try {
      process.env.SPROUTD_LINK_SPLIT_KB = "512";
      expect((await compile(f)).reused).toBe(false);
      settle(f);
      process.env.SPROUTD_LINK_JOBS = "2";
      expect((await compile(f)).reused).toBe(true);
      process.env.SPROUTD_LINK_JOBS = "7";
      expect((await compile(f)).reused).toBe(true);
    } finally {
      if (saved.split === undefined) delete process.env.SPROUTD_LINK_SPLIT_KB;
      else process.env.SPROUTD_LINK_SPLIT_KB = saved.split;
      if (saved.jobs === undefined) delete process.env.SPROUTD_LINK_JOBS;
      else process.env.SPROUTD_LINK_JOBS = saved.jobs;
    }
  });

  test("records nothing when an input changes while the compile runs (review 112)", async () => {
    const f = fixture();
    write(`${f.out}.rewrite`, "// saved again mid-compile");
    expect((await compile(f)).reused).toBe(false);
    expect(existsSync(join(f.cacheDir, MODULE_RECORD))).toBe(false);
    mkdirSync(f.cacheDir, { recursive: true });
    settle(f);
    // reverting to the first text must not reuse the module built from the second
    write(f.unit, "// emitted unit");
    expect((await compile(f)).reused).toBe(false);
    expect(runs(f.out)).toBe(2);
  });

  test("compiles every time without a build folder", async () => {
    const f = fixture();
    expect((await compile(f, { cacheDir: undefined })).reused).toBe(false);
    expect((await compile(f, { cacheDir: undefined })).reused).toBe(false);
    expect(runs(f.out)).toBe(2);
  });
});
