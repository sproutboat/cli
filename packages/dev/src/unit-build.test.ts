import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildStandaloneA21, UWS_PATCHES } from "@sproutboat/toolchain/a21";
import { buildFromUnits, type ObjectStore, type UnitBuildInput } from "./unit-build";

/** A compiler whose object is its source text and whose link joins the objects: enough to see what was compiled and linked. */
const FAKE_CC = `#!/bin/sh
dir=$(dirname "$0")
case " $* " in
  *" --version "*) echo "fake cc 1.0"; exit 0 ;;
  *" -M "*) [ -f "$dir/no-list" ] && exit 1; echo "unit.o: porf.h $dir/system.h"; exit 0 ;;
esac
echo "$*" >> "$dir/log"
[ -f "$dir/slow" ] && case " $* " in *" -c $(cat "$dir/slow") "*) sleep 0.5 ;; esac
[ -f "$dir/fail" ] && case " $* " in *"$(cat "$dir/fail")"*) echo broken >&2; exit 1 ;; esac
out=; source=; objects=; last=
for a in "$@"; do
  [ "$last" = "-o" ] && out=$a
  [ "$last" = "-c" ] && source=$a
  case "$a" in *.o) [ "$last" != "-o" ] && objects="$objects $a" ;; esac
  last=$a
done
if [ -n "$source" ]; then cat "$source" > "$out"; else cat $objects > "$out"; fi
`;

/** The lines of HttpParser.h that the toolchain's HTTP/1.0 patch leaves, so it finds nothing to do. */
const patchedHeader = UWS_PATCHES.at(-1)!
  .text.split("\n")
  .filter((line) => /^(?: |\+(?!\+\+ ))/.test(line))
  .map((line) => line.slice(1))
  .join("\n");

let base: string;
let cc: string;
let kept: Map<string, Uint8Array>;
let store: ObjectStore;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "sb-unit-build-"));
  cc = join(base, "bin/cc");
  await mkdir(dirname(cc));
  await writeFile(cc, FAKE_CC);
  await chmod(cc, 0o755);
  await writeFile(join(base, "bin/system.h"), "system 1");
  await mkdir(join(base, "uws/src"), { recursive: true });
  await mkdir(join(base, "uws/uSockets/src"), { recursive: true });
  await writeFile(join(base, "uws/src/HttpParser.h"), patchedHeader);
  await writeFile(join(base, "uws/uSockets/uSockets.a"), "");
  kept = new Map();
  store = {
    get: async (key) => kept.get(key) ?? null,
    put: async (key, object) => void kept.set(key, object),
  };
});
afterEach(() => rm(base, { recursive: true, force: true }));

type Program = { app?: string; runtime?: string; header?: string };

async function render({ app = "app 1", runtime = "runtime 1", header = "header 1" }: Program): Promise<string> {
  const dir = join(base, "units");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir);
  await writeFile(join(dir, "porf_main.c"), "/* sb_data_init: prepared */\n");
  await writeFile(join(dir, "worker.js.abc.c"), `/* ${app} */\n`);
  await writeFile(join(dir, "porf_runtime.c"), `#include <stdio.h>\n/* ${runtime} */\n`);
  await writeFile(join(dir, "porf_builtins.c"), "/* builtins */\n");
  await writeFile(join(dir, "porf.h"), `/* ${header} */\n`);
  return dir;
}

async function build(program: Program = {}, change: Partial<UnitBuildInput> = {}) {
  const outPath = join(base, "out");
  const units = await buildFromUnits({
    unitsDir: await render(program),
    appConfig: "/* config */\n",
    outPath,
    cc: [cc],
    cxx: [cc],
    uwsDir: join(base, "uws"),
    musl: true,
    store,
    ...change,
  });
  return { units, binary: await readFile(outPath, "utf8") };
}

/** porf_runtime.c, porf_builtins.c, the fetch bridge and the server */
const RUNTIME_UNITS = 4;
const ALL_REUSED = { reused: RUNTIME_UNITS, compiled: 0 };
const ALL_COMPILED = { reused: 0, compiled: RUNTIME_UNITS };

test("an edit of the app compiles the app only, and the binary is the one an empty store gives", async () => {
  expect((await build()).units).toEqual(ALL_COMPILED);
  const edited = await build({ app: "app 2" });
  expect(edited.units).toEqual(ALL_REUSED);
  expect(edited.binary).toContain("app 2");
  expect(kept.size).toBe(RUNTIME_UNITS);
  kept.clear();
  const again = await build({ app: "app 2" });
  expect(again.units).toEqual(ALL_COMPILED);
  expect(again.binary).toBe(edited.binary);
});

test("a changed runtime unit compiles alone; a changed porf.h compiles all", async () => {
  await build();
  const other = await build({ runtime: "runtime 2" });
  expect(other.units).toEqual({ reused: RUNTIME_UNITS - 1, compiled: 1 });
  expect(other.binary).toContain("runtime 2");
  expect((await build({ header: "header 2" })).units).toEqual(ALL_COMPILED);
  // and back: nothing was overwritten
  expect((await build()).units).toEqual(ALL_REUSED);
});

test("another compiler at the same path, another flag or another library header reuses nothing it touches", async () => {
  await build();
  await writeFile(cc, `${FAKE_CC}# rebuilt\n`);
  expect((await build()).units).toEqual(ALL_COMPILED);
  expect((await build({}, { extraCflags: ["-DX=1"] })).units).toEqual(ALL_COMPILED);
  expect((await build({}, { cc: [cc, "-target", "other"], cxx: [cc, "-target", "other"] })).units).toEqual(
    ALL_COMPILED,
  );
  await writeFile(join(base, "uws/src/App.h"), "edited");
  expect((await build()).units).toEqual({ reused: RUNTIME_UNITS - 1, compiled: 1 }); // the server
  process.env.CPATH = "/elsewhere";
  try {
    expect((await build()).units).toEqual(ALL_COMPILED);
  } finally {
    delete process.env.CPATH;
  }
});

test("a host build notices a changed system header, and reuses nothing when the compiler cannot list them", async () => {
  await build({}, { musl: false });
  expect((await build({}, { musl: false })).units).toEqual(ALL_REUSED);
  await writeFile(join(base, "bin/system.h"), "system 2");
  expect((await build({}, { musl: false })).units).toEqual(ALL_COMPILED);
  await writeFile(join(base, "bin/no-list"), "");
  const before = kept.size;
  expect((await build({}, { musl: false })).units).toEqual(ALL_COMPILED);
  expect(kept.size).toBe(before);
});

test("a build that fails half way leaves only whole objects, and the next one uses them", async () => {
  await writeFile(join(base, "bin/fail"), "worker.js");
  await expect(build()).rejects.toThrow("broken");
  await rm(join(base, "bin/fail"));
  const next = await build();
  expect(next.units.reused + next.units.compiled).toBe(RUNTIME_UNITS);
  const partly = next.binary;
  kept.clear();
  expect((await build()).binary).toBe(partly);
});

test("a build that fails ends after its last compiler, which would otherwise read the next build's file", async () => {
  await writeFile(join(base, "bin/fail"), "worker.js");
  await writeFile(join(base, "bin/slow"), "porf_runtime.c");
  // the two largest units, so both are being compiled when the second one fails
  const program = { runtime: "slow".repeat(100_000), app: "app".repeat(80_000) };
  await expect(build(program)).rejects.toThrow("broken");
  expect([...kept.values()].some((object) => Buffer.from(object).includes("slowslow"))).toBe(true);
  const stored = kept.size;
  await Bun.sleep(700);
  expect(kept.size).toBe(stored);
});

// The recipe is a copy: the toolchain has no way to compile one unit. This fails when the toolchain's changes.
test.each([true, false])(
  "the flags and the units are those of the toolchain's own build without LTO (musl: %p)",
  async (musl) => {
    const extra = { extraCflags: ["-DX=1"], extraLink: ["-lextra"] };
    const commands = async (dir: string) => {
      const lines = (await readFile(join(base, "bin/log"), "utf8")).trim().split("\n");
      await rm(join(base, "bin/log"));
      return new Set(
        lines.map((line) =>
          line
            .replaceAll(`${dir}/`, "")
            // the order of the include folders matters, that of the other words does not
            .replace(/(?:-I \S*uws\S* ?)+/g, (folders) => `${folders.trim().replaceAll(" ", ":")} `)
            .split(" ")
            .filter((word) => !/\.o$|^-o$|^-I$/.test(word) && word !== dir && word !== ".")
            .sort()
            .join(" "),
        ),
      );
    };
    const linesOf = (binary: string) => binary.split("\n").sort();
    const { binary } = await build({}, { musl, ...extra });
    const mine = await commands(join(base, "units"));
    const unitsDir = await render({});
    await writeFile(join(unitsDir, "sb_app_config.c"), "/* config */\n");
    const outPath = join(base, "out");
    const uwsDir = join(base, "uws");
    await buildStandaloneA21({ unitsDir, outPath, cc: [cc], cxx: [cc], uwsDir, musl, strip: true, ...extra });
    expect(mine).toEqual(await commands(unitsDir));
    expect(linesOf(binary)).toEqual(linesOf(await readFile(outPath, "utf8")));
  },
);

test("another units folder and another copy of the library give the same keys", async () => {
  await build();
  await cp(join(base, "uws"), join(base, "elsewhere"), { recursive: true });
  expect((await build({}, { uwsDir: join(base, "elsewhere") })).units).toEqual(ALL_REUSED);
});
