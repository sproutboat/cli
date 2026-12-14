/**
 * The folder `sproutd serve DIR` reads, written by `build --target sproutd`: module.so (last, by rename), the project's wrangler file as it is, and
 * build.json (the binding names compiled into the module and which vars serve fills from the wrangler file). docs/operations.md in sproutd has the rest.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { resourceRefs, type SproutboatConfig } from "./config";
import { isString, type JsonValue } from "./json";

export type SproutdVars = { env: string[]; baked: Record<string, JsonValue> };

/** wrangler-config.ts lets a number, boolean or object through as a var; the config type says string only. */
export type LayoutConfig = Omit<SproutboatConfig, "vars"> & { vars?: Record<string, JsonValue> };

/** String vars are read from the environment at serve time; every other value is baked into the module. */
export function splitVars(config: LayoutConfig): SproutdVars {
  const env: string[] = [];
  const baked: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(config.vars ?? {})) {
    if (isString(value)) env.push(name);
    else baked[name] = value;
  }
  return { env, baked };
}

/** The config the module is compiled from: string vars become environment-backed names, only the others stay baked. */
export function sproutdModuleConfig(config: LayoutConfig): SproutboatConfig {
  const { env, baked } = splitVars(config);
  const secrets = [...new Set([...(config.secrets ?? []), ...env])];
  const { vars: _vars, ...rest } = config;
  const next: SproutboatConfig = { ...rest };
  if (secrets.length > 0) next.secrets = secrets;
  if (Object.keys(baked).length > 0) {
    // SAFETY: the build bakes vars with JSON.stringify, so a number, boolean or object reaches the Worker as written.
    next.vars = baked as Record<string, string>;
  }
  return next;
}

export type SproutdBuildInfo = {
  schema: 1;
  name: string;
  compatibilityDate: string;
  bindings: {
    kv: string[];
    d1: string[];
    r2: string[];
    queues: string[];
    durableObjects: string[];
    services: string[];
    secrets: string[];
    crons: string[];
  };
  vars: SproutdVars;
};

const sorted = (names: string[]) => [...new Set(names)].sort();

/** What serve needs to know of the build (src/sproutd-wrangler.h `read_build_info` reads exactly this). */
export function sproutdBuildInfo(config: LayoutConfig): SproutdBuildInfo {
  return {
    schema: 1,
    name: config.name,
    compatibilityDate: config.compatibility_date,
    bindings: {
      kv: sorted(resourceRefs(config.kv_namespaces).map((ref) => ref.binding)),
      d1: sorted(resourceRefs(config.d1_databases).map((ref) => ref.binding)),
      r2: sorted(resourceRefs(config.r2_buckets).map((ref) => ref.binding)),
      queues: sorted(resourceRefs(config.queues).map((ref) => ref.binding)),
      durableObjects: sorted(Object.keys(config.durable_objects ?? {})),
      services: sorted((config.services ?? []).map((entry) => entry.binding)),
      secrets: sorted(config.secrets ?? []),
      crons: [...(config.triggers?.crons ?? [])],
    },
    vars: splitVars(config),
  };
}

/**
 * Only a wrangler file serve can read goes into the folder: JSON or JSONC, from the project itself. A compile kit also reads a
 * wrangler.toml (the build writes its JSON copy into the folder), so `viaKit` lets that through.
 */
export function checkWranglerFile(configFile: string, dialect: string, viaKit = false): string | undefined {
  if (dialect !== "wrangler")
    return `sproutd serve reads wrangler.jsonc: rename ${configFile} to wrangler.jsonc and write its bindings as Wrangler's`;
  if (viaKit && configFile === "wrangler.toml") return undefined;
  if (!/^wrangler\.jsonc?$/.test(configFile))
    return `sproutd serve reads wrangler.jsonc or wrangler.json, not ${configFile}: convert it (the project's file is what the folder carries)`;
  return undefined;
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

async function writeAtomic(path: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

export type WriteLayoutInput = {
  outDir: string;
  /** The compiled module (a file the build made). */
  modulePath: string;
  /** The project's wrangler file text and name (wrangler.jsonc or wrangler.json), copied as it is. */
  wranglerText: string;
  wranglerName: string;
  info: SproutdBuildInfo;
};

export type WrittenLayout = { dir: string; files: string[]; moduleSha: string; moduleBytes: number; changed: boolean };

/** build.json and the wrangler file first, the module last and by rename; a byte-identical module is left alone (no new mtime, no redeploy). */
export async function writeSproutdLayout(input: WriteLayoutInput): Promise<WrittenLayout> {
  const dir = resolve(input.outDir);
  await mkdir(dir, { recursive: true });
  const moduleBytes = new Uint8Array(await readFile(input.modulePath));
  const moduleSha = sha256(moduleBytes);
  const modulePath = resolve(dir, "module.so");
  let same = false;
  try {
    same =
      (await stat(modulePath)).size === moduleBytes.byteLength &&
      sha256(new Uint8Array(await readFile(modulePath))) === moduleSha;
  } catch {
    same = false;
  }
  // The other name of the wrangler file must not shadow this one: serve takes wrangler.jsonc first.
  const wranglerPath = resolve(dir, input.wranglerName);
  const other = resolve(dir, input.wranglerName === "wrangler.jsonc" ? "wrangler.json" : "wrangler.jsonc");
  await rm(other, { force: true });
  await writeAtomic(wranglerPath, input.wranglerText);
  await writeAtomic(resolve(dir, "build.json"), `${JSON.stringify(input.info, null, 2)}\n`);
  if (!same) {
    const staged = resolve(dir, `.module.so.${process.pid}.tmp`);
    await copyFile(input.modulePath, staged);
    await rename(staged, modulePath);
  }
  return {
    dir,
    files: ["module.so", basename(wranglerPath), "build.json"],
    moduleSha,
    moduleBytes: moduleBytes.byteLength,
    changed: !same,
  };
}
