import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildArtifact } from "./build";

// Real host builds (a few minutes), so only when asked: SB_NATIVE_BUILD_TESTS=1 bun test src/runtime-reuse.test.ts
const native = process.env.SB_NATIVE_BUILD_TESTS === "1" ? test : test.skip;

const literal = (text: string) => `export default { fetch() { return new Response("${text}"); } };`;
const padded = `export default { fetch(r) { return new Response(r.url.padStart(80, "*") + [3, 1].toSorted()); } };`;

/** The machine's toolchain with an object store of its own, so that a test decides what was built before. */
async function emptyStore(base: string, name: string): Promise<string> {
  const real = resolve(process.env.SPROUTBOAT_TOOLCHAIN_CACHE ?? join(homedir(), ".cache/sproutboat"));
  const cache = join(base, name);
  await mkdir(cache);
  await mkdir(real, { recursive: true });
  for (const entry of await readdir(real))
    if (!entry.startsWith("objects")) await symlink(join(real, entry), join(cache, entry));
  return cache;
}

native(
  "an edit reuses the runtime, and a binary does not depend on what was built before or at the same time",
  async () => {
    const base = await mkdtemp(join(tmpdir(), "sb-reuse-"));
    const before = process.env.SPROUTBOAT_TOOLCHAIN_CACHE;
    const build = async (project: string, source: string) => {
      const projectDir = join(base, project);
      const config = { name: "reuse", main: "src/index.js", compatibility_date: "2026-10-01" };
      const sourcePath = join(projectDir, "src/index.js");
      await mkdir(join(projectDir, "src"), { recursive: true });
      const built = await buildArtifact({
        projectDir,
        config,
        sourcePath,
        source,
        target: "host",
        transport: "embedded",
        lto: false,
      });
      return { units: built.runtimeUnits!, binary: await readFile(join(built.artifactDir, "sprout")) };
    };
    try {
      const history = await emptyStore(base, "history");
      process.env.SPROUTBOAT_TOOLCHAIN_CACHE = history;
      const cold = await build("a", literal("one"));
      expect(cold.units.compiled).toBeGreaterThan(5);
      expect((await build("a", literal("a longer text"))).units).toEqual({
        reused: cold.units.reused + cold.units.compiled,
        compiled: 0,
      });
      const changed = await build("a", padded);
      expect(changed.units.compiled).toBeGreaterThan(0);
      const back = await build("a", literal("two"));
      expect(back.units.compiled).toBe(0);

      // every object damaged: all are compiled again, none is linked
      for (const name of await readdir(join(history, "objects"))) {
        const path = join(history, "objects", name);
        const object = await readFile(path);
        object[object.length >> 1]! ^= 1;
        await writeFile(path, object);
      }
      const repaired = await build("a", literal("three"));
      expect(repaired.units).toEqual({ reused: 0, compiled: cold.units.reused + cold.units.compiled });

      // the same sources with nothing built before, both at once in one project
      process.env.SPROUTBOAT_TOOLCHAIN_CACHE = await emptyStore(base, "fresh");
      const [two, pad] = await Promise.all([build("b", literal("two")), build("b", padded)]);
      expect(two.binary.equals(back.binary)).toBe(true);
      expect(pad.binary.equals(changed.binary)).toBe(true);
    } finally {
      if (before === undefined) delete process.env.SPROUTBOAT_TOOLCHAIN_CACHE;
      else process.env.SPROUTBOAT_TOOLCHAIN_CACHE = before;
      await rm(base, { recursive: true, force: true });
    }
  },
  900_000,
);
