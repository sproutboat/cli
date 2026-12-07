/**
 * The sproutd module build's input digest and reuse record: hash everything that can change the compiled module, keep
 * the last module beside the build folder, and skip the compile when the same inputs meet an intact module (doc 104 fix 2).
 * A digest that cannot be computed is never a reason to reuse: the caller compiles as before.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isSafeInteger, isString, jsonObject, parseJsonValue } from "./json";

/** The module `sproutd serve` loads; the reuse record lives beside it. */
export const MODULE_FILE = "module.so";
export const MODULE_RECORD = ".module-cache.json";

/** What the module is compiled against: a sproutd checkout with its built generation, or a release kit that has its own. */
export type ModuleTarget =
  | { kind: "checkout"; sproutd: string; generation: string }
  /** The kit's `dir` holds the pipeline and its `manifest.json` lists the files the release hashed. */
  | { kind: "kit"; version: string; dir: string };

export type ModuleDigestInput = {
  cliVersion: string;
  project: string;
  /** The emitted JS unit the compile starts from (`sprout.generated.js`). */
  unit: string;
  target: ModuleTarget;
  /** Files the compiler reads by itself, by label: the kit compiles the project's wrangler file rather than a unit. */
  files?: Record<string, string>;
  /** `SPROUTD_LINK_SPLIT_KB` as the compile will see it: the only link setting that changes bytes. */
  splitKb: string;
  /** The Bun that runs compile-app, and the one it runs Porffor on when `SPROUTD_BUN` names another. */
  bun: { path: string; version: string };
  env: Record<string, string | undefined>;
};

/** Files of the generation that decide the module: the same set as sproutd's `admissionKey`, plus nothing native. */
function generationFiles(generation: string): string[] {
  const root = resolve(generation);
  return [
    join(root, "manifest.json"),
    ...["shared-prelude.js", "anchor-ns.js", "app.js", "worker.js", "metadata.json"].map((file) =>
      join(root, "app-0", file),
    ),
    ...walk(join(root, "compiler/compiler"), ".js", true),
    ...walk(join(root, "compiler/runtime"), ".js", false),
  ];
}

/** The compile pipeline itself: compile-app, its dependency pins, and the scanner, packer and linker it imports. */
function compilerFiles(sproutd: string): string[] {
  const root = resolve(sproutd);
  return [
    "build/compile-app.ts",
    "build/deps.ts",
    "build/link-app.ts",
    "build/split-unit.ts",
    "build/a21/compile-app.ts",
    "build/a21/build-dynamic-apps.ts",
    ...walk(join(root, "vendor/toolchain/a21/compile"), ".ts", true).map((file) => relative(root, file)),
  ].map((file) => resolve(root, file));
}

function walk(root: string, extension: string, recursive: boolean): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && recursive) found.push(...walk(path, extension, recursive));
    else if (entry.isFile() && entry.name.endsWith(extension)) found.push(path);
  }
  return found.sort();
}

function walkAll(root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...walkAll(path));
    else if (entry.isFile()) found.push(path);
  }
  return found.sort();
}

/**
 * The kit's files: the ones its manifest lists with a sha256, or the whole directory for a hand-built kit that lists none.
 * The version alone is not enough: a rebuilt kit of the same version compiles different bytes.
 */
function kitFiles(dir: string): string[] {
  const root = resolve(dir);
  const manifest = jsonObject(parseJsonValue(readFileSync(join(root, "manifest.json"), "utf8")));
  const files = manifest?.files;
  const listed = Object.keys(files === undefined ? {} : (jsonObject(files) ?? {})).filter(
    (name) => name !== "" && !name.startsWith("/") && !name.split(/[\\/]/).includes(".."),
  );
  return (listed.length > 0 ? listed.map((name) => resolve(root, name)) : walkAll(root)).sort();
}

/** `SPROUTD_*` settings the digest does not hash generically: the four that provably cannot change bytes, and the two
 * hashed by their own value (the bun path, the zig binary's size and mtime). Everything else is hashed, including a
 * variable added to build/ later. */
const ENV_NOT_HASHED = new Set([
  "SPROUTD_LINK_JOBS",
  "SPROUTD_LINK_SPLIT_STRICT",
  "SPROUTD_COMPAT_TIMEOUT_S",
  "SPROUTD_CACHE",
  "SPROUTD_BUN",
  "SPROUTD_ZIG",
]);

/** A sha256 over every input, labelled and separated so two different inputs cannot hash alike. Throws on any doubt. */
export function moduleInputDigest(input: ModuleDigestInput): string {
  const hash = createHash("sha256");
  const add = (label: string, bytes: string | Uint8Array) => {
    hash.update(`${label}\0`);
    hash.update(bytes);
    hash.update("\0");
  };
  add("cli", input.cliVersion);
  add("project", input.project);
  add("split-kb", input.splitKb);
  add("bun", `${input.bun.version}\0${input.bun.path}`);
  add("SPROUTD_BUN", input.env.SPROUTD_BUN ?? "");
  if (input.env.SPROUTD_ZIG !== undefined) {
    const zig = statSync(input.env.SPROUTD_ZIG);
    add("SPROUTD_ZIG", `${resolve(input.env.SPROUTD_ZIG)}\0${zig.size}\0${zig.mtimeMs}`);
  }
  // Every other SPROUTD_* is hashed, because the compile inherits the environment: SPROUTD_TARGET alone changes the link
  // target of every app (review 183).
  for (const name of Object.keys(input.env).sort()) {
    if (!name.startsWith("SPROUTD_") || ENV_NOT_HASHED.has(name)) continue;
    add(`env/${name}`, input.env[name] ?? "");
  }
  add("unit", readFileSync(input.unit));
  if (input.target.kind === "checkout") {
    const { sproutd, generation } = input.target;
    for (const [label, root, files] of [
      ["generation", generation, generationFiles(generation)],
      ["sproutd", sproutd, compilerFiles(sproutd)],
    ] as const) {
      for (const file of files) {
        const name = relative(root, file).split(sep).join("/");
        add(`${label}/${name}`, readFileSync(file));
      }
    }
  } else {
    const root = resolve(input.target.dir);
    add("kit", input.target.version);
    add("kit/manifest.json", readFileSync(join(root, "manifest.json")));
    for (const file of kitFiles(root)) {
      add(`kit/${relative(root, file).split(sep).join("/")}`, readFileSync(file));
    }
  }
  for (const [label, file] of Object.entries(input.files ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    add(`file/${label}`, readFileSync(file));
  }
  return hash.digest("hex");
}

export type ModuleRecord = {
  schema: 1;
  /** The input digest the module was built from. */
  digest: string;
  module: typeof MODULE_FILE;
  /** sha256 of `module.so` as the build wrote it. */
  sha256: string;
  bytes: number;
  cliVersion: string;
  builtAt: string;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * The module in `cacheDir` when the record says it was built from this digest and its bytes still hash to the recorded
 * sha256: a missing, truncated or edited module is a rebuild, never a reuse.
 */
export function reusableModule(cacheDir: string, digest: string): string | undefined {
  try {
    const record = jsonObject(parseJsonValue(readFileSync(join(cacheDir, MODULE_RECORD), "utf8")));
    if (record === undefined || record.schema !== 1) return undefined;
    if (!isString(record.digest) || !isString(record.sha256) || !isSafeInteger(record.bytes)) return undefined;
    if (record.digest !== digest) return undefined;
    const module = join(cacheDir, MODULE_FILE);
    if (!existsSync(module) || statSync(module).size !== record.bytes) return undefined;
    return sha256(readFileSync(module)) === record.sha256 ? module : undefined;
  } catch {
    return undefined;
  }
}

/** The module a build wrote, as that build measured it: the kit reports the sha256 and size it wrote (review 183). */
export type BuiltModule = { path: string; sha256: string; bytes: number };

/** Write the record for a module of known bytes. A failure only costs a rebuild. */
function writeRecord(cacheDir: string, digest: string, module: BuiltModule, cliVersion: string): void {
  try {
    const record: ModuleRecord = {
      schema: 1,
      digest,
      module: MODULE_FILE,
      sha256: module.sha256,
      bytes: module.bytes,
      cliVersion,
      builtAt: new Date().toISOString(),
    };
    mkdirSync(cacheDir, { recursive: true });
    const path = join(cacheDir, MODULE_RECORD);
    const staged = `${path}.${process.pid}.tmp`;
    writeFileSync(staged, `${JSON.stringify(record, null, 2)}\n`);
    renameSync(staged, path);
  } catch {
    // The next build compiles again.
  }
}

/** Record the module a successful compile wrote, for the next build with the same digest. A failure only costs a rebuild. */
export function recordModule(cacheDir: string, digest: string, modulePath: string, cliVersion: string): void {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(modulePath);
  } catch {
    return;
  }
  writeRecord(cacheDir, digest, { path: modulePath, sha256: sha256(bytes), bytes: bytes.byteLength }, cliVersion);
}

/**
 * Record a module the build measured while it wrote it. It is never read again here: a second build into the same folder
 * can replace it meanwhile, and recording that one under this digest would pin the wrong module. A file that is gone or of
 * another size records nothing; `reusableModule` hashes whatever is there before it reuses it.
 */
export function recordBuiltModule(cacheDir: string, digest: string, built: BuiltModule, cliVersion: string): void {
  try {
    if (statSync(built.path).size !== built.bytes) return;
  } catch {
    return;
  }
  writeRecord(cacheDir, digest, built, cliVersion);
}
