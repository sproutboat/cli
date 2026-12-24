import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  HTTP10_SHIM_STAMP,
  NATIVE_FETCH_A22_BRIDGE,
  patchUwsHttp10,
  prepareMainUnit,
  standaloneShimSource,
} from "@sproutboat/toolchain/a21";
import { APP_CONFIG_UNIT, isAppUnit } from "./app-unit";
import { splitUnit } from "./split-c";

/** Compiled runtime units kept between builds, found by a hash of everything that shapes them. */
export type ObjectStore = {
  /** The object kept under `key`, checked to be whole, or null. */
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, object: Uint8Array): Promise<void>;
};

/** How many of the runtime's C units a build took from the store and how many it compiled. */
export type RuntimeUnits = { reused: number; compiled: number };

export type UnitBuildInput = {
  /** Porffor's split output for the sources of `splitAppUnit`. */
  unitsDir: string;
  appConfig: string;
  outPath: string;
  cc: string[];
  cxx: string[];
  uwsDir: string;
  extraLink?: string[];
  extraCflags?: string[];
  musl: boolean;
  store: ObjectStore;
  signal?: AbortSignal;
};

/** Part sizes: small enough that no part trails the others on 4 cores, large enough that few inlining chances are lost. */
const RUNTIME_PART_BYTES = 512 * 1024;
const APP_PART_BYTES = 256 * 1024;

/** Environment variables that change what a C compiler reads or writes. */
const COMPILER_ENV = [
  "CPATH",
  "C_INCLUDE_PATH",
  "CPLUS_INCLUDE_PATH",
  "COMPILER_PATH",
  "GCC_EXEC_PREFIX",
  "SDKROOT",
  "DEVELOPER_DIR",
  "MACOSX_DEPLOYMENT_TARGET",
  "ZIG_LIB_DIR",
  "CCC_OVERRIDE_OPTIONS",
  "NIX_CFLAGS_COMPILE",
];

function digest(...parts: (string | Uint8Array)[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${part.length}\0`).update(part);
  return hash.digest("hex");
}

async function run(argv: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const child = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", signal });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  signal?.throwIfAborted();
  if (code !== 0)
    throw new Error(
      `${argv.slice(0, 2).join(" ")} failed (${code}):\n${(err || out).trim().split("\n").slice(-20).join("\n")}`,
    );
  return out;
}

/** The compiler itself: its executable's bytes and all it says about its version. The same path can be another compiler tomorrow. */
export async function compilerIdentity(argv: string[], cwd: string): Promise<string> {
  const executable = Bun.which(argv[0]!) ?? argv[0]!;
  const environment = COMPILER_ENV.map((name) => `${name}=${process.env[name] ?? ""}`).join("\n");
  const version = await run([...argv, "--version"], cwd);
  return digest(await readFile(executable), version, argv.slice(1).join("\0"), environment, process.arch);
}

/** The headers a compile can include from outside its own folder, by content: a pinned library whose files were edited is another library. */
async function headersIdentity(flags: string[]): Promise<string> {
  const parts: (string | Uint8Array)[] = [];
  for (const [at, flag] of flags.entries()) {
    if (flag !== "-I") continue;
    const dir = flags[at + 1]!;
    const names = (await readdir(dir, { recursive: true })).filter((name) => /\.(?:h|hpp|inc)$/.test(name)).sort();
    for (const name of names) parts.push(name, await readFile(join(dir, name)));
  }
  return digest(...parts);
}

/**
 * The same with the system's headers, which can change under the same compiler: every file the compiler says these units
 * include. Null when it cannot say, as `zig cc` cannot: then nothing is safe to reuse.
 */
async function systemHeadersIdentity(argv: string[], units: string[], dir: string): Promise<string | null> {
  const rules = await run([...argv, "-I", ".", "-M", ...units], dir).catch(() => null);
  if (rules === null) return null;
  const listed = rules
    .replaceAll("\\\n", " ")
    .split(/(?<!\\)\s+/)
    .map((path) => path.replaceAll("\\ ", " "));
  const headers = [...new Set(listed.filter((path) => path.startsWith("/")))].sort();
  if (headers.length === 0) return null;
  return digest(...(await Promise.all(headers.map((path) => readFile(path)))));
}

/** `identity` null: objects of this language are neither kept nor reused. */
type Language = { compiler: string[]; flags: string[]; identity: string | null };

/** The compile recipe of the toolchain's `buildStandaloneA21` for a build without LTO; a test compares the two. */
async function recipes(input: UnitBuildInput, units: Unit[]): Promise<{ c: Language; cpp: Language }> {
  const extra = input.extraCflags ?? [];
  const common = [
    "-fno-exceptions",
    "-fno-unwind-tables",
    "-fno-asynchronous-unwind-tables",
    "-fno-ident",
    "-ffunction-sections",
    "-fdata-sections",
    "-ffp-contract=off",
    "-O3",
    "-w",
  ];
  const cxx = ["-std=c++20", "-fno-rtti", "-DUWS_NO_ZLIB", "-DUWS_HTTPRESPONSE_NO_WRITEMARK", "-DLIBUS_NO_SSL"];
  const uws = ["-I", join(input.uwsDir, "src"), "-I", join(input.uwsDir, "uSockets/src")];
  const including = units.filter(({ name, text }) => !isAppUnit(name) && /^\s*#\s*include\s*</m.test(text));
  const language = async (compiler: string[], flags: string[], suffix: string): Promise<Language> => {
    const sources = including.filter(({ name }) => name.endsWith(suffix)).map(({ name }) => name);
    // Paths of include folders differ between machines and say nothing: what is in them does.
    const named = flags.filter((flag, at) => flag !== "-I" && flags[at - 1] !== "-I");
    const [compilerId, headers] = await Promise.all([
      compilerIdentity(compiler, input.unitsDir),
      // A musl build includes Zig's own headers, which come with the pinned Zig, and those of the `-I` folders.
      input.musl ? headersIdentity(flags) : systemHeadersIdentity([...compiler, ...flags], sources, input.unitsDir),
    ]);
    return { compiler, flags, identity: headers && digest(compilerId, headers, named.join("\0")) };
  };
  const [c, cpp] = await Promise.all([
    language(input.cc, [...common, ...extra], ".c"),
    language(input.cxx, [...cxx, ...uws, "-pthread", ...common, ...extra], ".cpp"),
  ]);
  return { c, cpp };
}

type Unit = { name: string; text: string };

/** Write the units this build adds to Porffor's, and cut the large ones so that they compile side by side. */
async function prepareUnits(input: UnitBuildInput): Promise<Unit[]> {
  const dir = input.unitsDir;
  prepareMainUnit(join(dir, "porf_main.c"));
  for (const file of (await readdir(dir)).filter((name) => name.endsWith(".c"))) {
    const parts = splitUnit(
      await readFile(join(dir, file), "utf8"),
      isAppUnit(file) ? APP_PART_BYTES : RUNTIME_PART_BYTES,
    );
    if (parts.length === 1) continue;
    const name = file.slice(0, -".c".length);
    for (const [at, text] of parts.entries()) await writeFile(join(dir, `${name}.part${at}.c`), text);
    await rm(join(dir, file));
  }
  await patchUwsHttp10(input.uwsDir);
  await writeFile(join(dir, APP_CONFIG_UNIT), input.appConfig);
  await writeFile(join(dir, "porf_native_fetch_a22.c"), NATIVE_FETCH_A22_BRIDGE);
  await writeFile(join(dir, "porf_server.cpp"), `// ${HTTP10_SHIM_STAMP}\n${standaloneShimSource()}`);
  const names = (await readdir(dir)).filter((name) => /\.(?:c|cpp)$/.test(name));
  const units = await Promise.all(names.map(async (name) => ({ name, text: await readFile(join(dir, name), "utf8") })));
  // Largest first, so none trails the batch.
  return units.sort((a, b) => b.text.length - a.text.length || (a.name < b.name ? -1 : 1));
}

/**
 * Build a standalone binary without LTO from an app unit and the runtime's units, taking every runtime object the store has.
 * What is linked, and in which order, depends on the units alone, so the binary does not depend on earlier builds.
 */
export async function buildFromUnits(input: UnitBuildInput): Promise<RuntimeUnits> {
  const dir = resolve(input.unitsDir);
  const objectsDir = join(dir, "objects");
  await mkdir(objectsDir, { recursive: true });
  const uSockets = join(input.uwsDir, "uSockets/uSockets.a");
  if (!existsSync(uSockets)) throw new Error(`no uSockets.a at ${uSockets}`);

  const units = await prepareUnits(input);
  const { c, cpp } = await recipes(input, units);
  const header = await readFile(join(dir, "porf.h"));

  const count: RuntimeUnits = { reused: 0, compiled: 0 };
  const compileUnit = async ({ name, text }: Unit) => {
    const language = name.endsWith(".cpp") ? cpp : c;
    const object = join(objectsDir, `${name}.o`);
    const { identity } = language;
    const key = isAppUnit(name) || identity === null ? null : digest(identity, header, text);
    const kept = key === null ? null : await input.store.get(key);
    if (kept !== null) {
      await writeFile(object, kept);
      count.reused++;
      return;
    }
    await run([...language.compiler, ...language.flags, "-I", ".", "-c", name, "-o", object], dir, input.signal);
    if (!isAppUnit(name)) count.compiled++;
    if (key !== null) await input.store.put(key, await readFile(object));
  };
  let next = 0;
  const failures: unknown[] = [];
  const worker = async () => {
    try {
      for (let unit = units[next++]; unit !== undefined && failures.length === 0; unit = units[next++])
        await compileUnit(unit);
    } catch (error) {
      failures.push(error);
    }
  };
  // A failed build waits for its compilers too: one still running would read the next build's file and keep it under this key.
  await Promise.all(Array.from({ length: Math.max(2, navigator.hardwareConcurrency || 4) }, worker));
  if (failures.length > 0) throw failures[0];

  const gc =
    process.platform === "darwin" && !input.musl
      ? ["-Wl,-dead_strip", "-Wl,-dead_strip_dylibs"]
      : ["-Wl,--gc-sections"];
  await run(
    [
      ...input.cxx,
      ...(input.musl ? ["-static"] : []),
      "-o",
      input.outPath,
      "-pthread",
      "-O3",
      ...gc,
      ...units.map((unit) => join("objects", `${unit.name}.o`)),
      ...(input.extraLink ?? []),
      uSockets,
      "-lm",
      "-s",
    ],
    dir,
    input.signal,
  );
  // The store has the runtime's objects; a second copy here would only take disk space.
  await rm(objectsDir, { recursive: true, force: true });
  return count;
}
