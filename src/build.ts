import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { readAssetRules, walkAssets, type AssetManifest } from "./assets";
import { assetsRefusal } from "./assets-guard";
import { queueSettings, resourceRefs, type SproutboatConfig } from "./config";
import { ensureSqliteObject } from "./sqlite";
import { sqliteStamp } from "./sqlite";
import { bearsslStamp, ensureBearssl } from "./bearssl";
import { compileSprout, loadPrelude, ltoEnabled, porfforChannel, PORFFOR_LAUNCH, type Transport } from "./compile";
import { compileCached } from "./compile-cache";
import { dropLock, holdLock, lockWaitNotice } from "./held-locks";
import { objectStore, objectStoreRoot, OBJECT_STORE_LIMIT, pruneObjects } from "./object-store";
import type { RuntimeUnits } from "@sproutboat/dev/unit-build";
import type { BuildTarget } from "./targets";
import { integrationSourceFiles } from "@sproutboat/dev/identity";
import {
  ARTIFACT_SCHEMA_VERSION,
  CAPABILITY_PROFILE,
  DEPLOY_TARGET,
  hostTarget,
  RUNTIME,
  type ArtifactManifest,
} from "./manifest";
import { ensureZig, esbuildVersion, hostCompilerIdentity, porfforVersion, toolchainStamp } from "./toolchain";
import {
  A21_STANDALONE_FINGERPRINT,
  PORFFOR_A28_ARCHIVE_SHA256,
  PORFFOR_A28_COMMIT_FULL,
} from "@sproutboat/toolchain/a21";
import { version as toolchainPackageVersion } from "@sproutboat/toolchain/package.json" with { type: "json" };
import { version as cliVersion } from "../package.json" with { type: "json" };
import { reachesSubtle, wrapNativeFetchHandler } from "./wrap";

export type BuildInput = {
  projectDir: string;
  config: SproutboatConfig;
  sourcePath: string;
  /**
   * The bundled module (#89). When present this is what gets hashed and
   * compiled, so the artifact tracks every imported file rather than just the
   * entry point — change a dependency, get a different version.
   */
  source?: string;
  /**
   * `host` (#62) compiles for this machine instead of cross-compiling for a
   * box, so `sproutboat dev` can run the sprout locally. The manifest records
   * the real target, which is what stops the result being deployed.
   */
  target?: BuildTarget;
  /** #15 — `embedded` compiles SQLite into the sprout instead of a broker
   *  transport. Defaults to the broker transport. */
  transport?: Transport;
  /**
   * `dev` compiles at -O0, which is roughly three times faster and produces a
   * bigger binary. Only for artifacts that cannot be deployed: `deploy` refuses
   * a host build already, and this defaults to `release` so a caller has to ask
   * for the fast path deliberately.
   */
  optimize?: "dev" | "release";
  /**
   * Link-time optimization for the alpha 22 standalone build. Defaults to on (`-flto -O3`, the release
   * build). `false` keeps -O3 per unit but links without LTO: about 1.5 to 2x faster cold, a link of
   * ~90 MB instead of 1.1 to 1.6 GB, and a binary that serves fewer requests per second. A separate
   * input to the compile cache key, so the two kinds of binary never share an entry.
   */
  lto?: boolean;
  /**
   * `false` keeps the assets settings (not_found_handling, run_sprout_first, the binding) but bakes none of the files into the module. The
   * Cloud deploy sets it: its files travel as an asset manifest to the Cloud's asset store and its edge serves them, so the module carries
   * none and its static data stays far under the ABI region (1 MiB). Defaults to `true`: a standalone binary has no files beside it.
   */
  bakeAssets?: boolean;
  /** Reuse a previously compiled native sprout when only sidecar assets changed. */
  reuseSproutPath?: string;
  /** An isolated artifact directory, used by dev candidates to avoid mixing snapshots. */
  outputDirectory?: string;
  /** Stable compiler input used only by the local dev loop. */
  generatedPath?: string;
};

export type BuildOutput = {
  artifactDir: string;
  manifest: ArtifactManifest;
  compileCache: "hit" | "miss" | "bypass";
  compileMs: number;
  /** For a build that keeps the runtime's objects: how many it had and how many it compiled. */
  runtimeUnits?: RuntimeUnits;
};

/** Baking megabytes of assets into the module makes the Porffor compile crawl;
 *  past this it is the wrong tool and the error says what to do instead. */
const MAX_BAKED_ASSET_BYTES = 8_000_000;

function digest(value: Uint8Array | string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

async function integrationIdentity(): Promise<string> {
  // A published CLI has immutable bundled integration code and a release
  // version. Source checkouts also hash their live files, so local edits never
  // accidentally reuse a binary compiled by an earlier checkout state.
  if (import.meta.url.includes("/$bunfs/")) {
    const executable = await stat(process.execPath);
    return `release:${cliVersion}:${executable.size}:${executable.mtimeMs}`;
  }
  // The patched compiler and the standalone sources are keyed separately (the patch series hash and
  // A21_STANDALONE_FINGERPRINT in the compile key), so this covers the CLI's own integration code.
  const files = [
    ...["build.ts", "sqlite.ts"].map((file) => resolve(import.meta.dir, file)),
    ...integrationSourceFiles(),
  ];
  return digest(Buffer.concat(await Promise.all(files.map((file) => readFile(file)))));
}

async function acquireArtifactLock(artifactDir: string): Promise<string> {
  const lock = `${artifactDir}.lock`;
  await mkdir(dirname(lock), { recursive: true });
  const deadline = Date.now() + 12 * 60_000;
  const notice = lockWaitNotice(lock);
  while (true) {
    try {
      holdLock(lock);
      return lock;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if (Date.now() > deadline)
        throw new Error(
          `timed out waiting for artifact lock ${lock}; if no other build is running, delete that folder`,
        );
      notice();
      const info = await stat(lock).catch(() => null);
      if (info && Date.now() - info.mtimeMs > 15 * 60_000) await rm(lock, { recursive: true, force: true });
      else await Bun.sleep(100);
    }
  }
}

/**
 * Everything a build derives before the native compile: bindings, assets,
 * version metadata and the wrapped module itself. Every check that can fail a
 * build on its source or config (a missing asset dir, oversized baked assets,
 * a handler without a default export) runs here, so `emitGenerated` fails
 * exactly where `buildArtifact` would.
 */
async function prepareBuild(input: BuildInput) {
  const source = input.source ?? (await readFile(input.sourcePath));
  const sourceHash = digest(source);
  const target = input.target ?? "linux-x86_64";
  const embedded = input.transport === "embedded";
  if (target === "linux-arm64" && !embedded)
    throw new Error("linux-arm64 builds are for --standalone: the platform that `deploy` targets runs x86_64");

  // #74 — split each storage-binding array into its binding-name list (the
  // legacy shape the prelude/broker read) plus a `resources` map { binding ->
  // { kind, id } } for the entries that name an account-level resource id.
  const refsByKind = {
    kv: resourceRefs(input.config.kv_namespaces),
    d1: resourceRefs(input.config.d1_databases),
    r2: resourceRefs(input.config.r2_buckets),
    queue: resourceRefs(input.config.queues),
  };
  const resources: Record<string, { kind: string; id: string }> = {};
  for (const [kind, refs] of Object.entries(refsByKind)) {
    for (const ref of refs) if (ref.id) resources[ref.binding] = { kind, id: ref.id };
  }
  const bindings = {
    kv: refsByKind.kv.map((ref) => ref.binding),
    secrets: input.config.secrets ?? [],
    d1: refsByKind.d1.map((ref) => ref.binding),
    r2: refsByKind.r2.map((ref) => ref.binding),
    queues: refsByKind.queue.map((ref) => ref.binding),
    // Each queue's name and consumer settings (runtime 0.32): the sprout names batches and
    // applies retries with them, the broker batches with them. Older readers ignore it.
    queueConfig: queueSettings(input.config.queues),
    analytics: input.config.analytics_engine_datasets ?? [],
    do: Object.entries(input.config.durable_objects ?? {}).map(([binding, className]) => ({ binding, className })),
    services: input.config.services ?? [],
    crons: input.config.triggers?.crons ?? [],
    ratelimiters: input.config.ratelimiters ?? [],
    assets: input.config.assets?.binding ?? "",
    // Baked plain values, read as env.NAME. The broker never serves these (they
    // are compiled in via SPROUTBOAT_VARS_JSON); they ride along so the control
    // plane can show what a version was built with. Not secret — `secrets` is
    // that, and it carries names only.
    vars: input.config.vars ?? {},
    resources,
  };

  const host = target === "host";
  const assetDir = input.config.assets ? resolve(input.projectDir, input.config.assets.directory) : undefined;
  if (
    assetDir &&
    !(await stat(assetDir)
      .then((s) => s.isDirectory())
      .catch(() => false))
  ) {
    throw new Error(`assets.directory "${input.config.assets?.directory}" not found: run your site build first`);
  }
  const assetRefusal = input.config.assets && assetsRefusal(input.projectDir, input.config.assets.directory);
  if (assetRefusal) throw new Error(assetRefusal);
  let assetManifest: AssetManifest | undefined;
  if (assetDir && input.config.assets) {
    assetManifest = {
      notFound: input.config.assets.not_found_handling ?? "none",
      runSproutFirst: input.config.assets.run_sprout_first ?? false,
      files: walkAssets(assetDir),
    };
    // #61 — `_headers`/`_redirects` ride along for the edge to apply.
    const rules = readAssetRules(assetDir);
    if (rules.headers.length) assetManifest.headers = rules.headers;
    if (rules.redirects.length) assetManifest.redirects = rules.redirects;
  }
  // #15 — an embedded binary has no files beside it, so assets are baked into
  // the module. Read them from the source directory: the artifact copy happens
  // after the compile, and the compile is what needs them. Bytes travel as a
  // latin1 string, one char per byte, which is what the asset shim hands back.
  let bakedAssets: { manifest: AssetManifest; files: Record<string, string> } | undefined;
  if (embedded && assetDir && assetManifest && input.bakeAssets === false) {
    // The settings only, as a Cloud deploy of an empty assets directory always had: the files are in the Cloud's asset store.
    bakedAssets = {
      manifest: { notFound: assetManifest.notFound, runSproutFirst: assetManifest.runSproutFirst, files: {} },
      files: {},
    };
  } else if (embedded && assetDir && assetManifest) {
    const files: Record<string, string> = {};
    let total = 0;
    for (const key of Object.keys(assetManifest.files)) {
      const bytes = await readFile(resolve(assetDir, `.${key}`));
      total += bytes.byteLength;
      if (total > MAX_BAKED_ASSET_BYTES) {
        throw new Error(
          `assets are too large to compile into a standalone binary (over ${MAX_BAKED_ASSET_BYTES / 1_000_000} MB). ` +
            "Serve them from R2, or drop the assets binding and put a web server in front.",
        );
      }
      files[key] = bytes.toString("latin1");
    }
    bakedAssets = { manifest: assetManifest, files };
  }

  // Version metadata is compiled into the executable. Its timestamp makes a
  // new binary necessary on every build when this binding is configured.
  const builtAt = new Date().toISOString();
  const versionId = digest(
    JSON.stringify({ sourceHash, target, config: input.config, assets: assetManifest, toolchain: toolchainStamp() }),
  ).slice("sha256:".length, 24);
  const versionMetadata = input.config.version_metadata
    ? { binding: input.config.version_metadata, id: versionId, tag: input.config.name, timestamp: builtAt }
    : undefined;
  const generatedSource = wrapNativeFetchHandler(
    source.toString(),
    await loadPrelude(input.transport ?? "broker"),
    input.config.vars ?? {},
    bindings,
    undefined,
    input.config.compatibility_date,
    input.config.name,
    bakedAssets,
    input.transport,
    versionMetadata,
    // Drop crypto.subtle (about 330 KB, and BearSSL on the link line) from a handler that never names it.
    "auto",
  );
  // The broker transport links no BearSSL of its own; a handler that uses crypto.subtle needs it.
  const subtle = !embedded && reachesSubtle(source.toString());
  return {
    subtle,
    sourceHash,
    target,
    embedded,
    host,
    bindings,
    assetDir,
    assetManifest,
    bakedAssets,
    builtAt,
    versionId,
    versionMetadata,
    generatedSource,
  };
}

/**
 * One directory per project and build shape. A compile works in a folder below
 * it (see `inUnitDir`) that the next one uses again, so unchanged units (the
 * uWebSockets server alone is ~1.75 s of clang) are not rebuilt.
 * A build that succeeded and `--emit-only` write `sprout.generated.js` here; sproutd's build scripts read it.
 */
function unitDirFor(input: BuildInput): string {
  return resolve(
    input.projectDir,
    ".sproutboat/porffor-units",
    `${input.target ?? "linux-x86_64"}-${input.transport ?? "broker"}-${input.optimize ?? "release"}`,
  );
}

/**
 * Whether the app is compiled as a unit of its own, with the runtime's objects kept between builds: a standalone build
 * without LTO. A broker build has no such mode, and with LTO the link compiles the whole program every time.
 */
function keepsRuntimeObjects(input: BuildInput): boolean {
  return input.transport === "embedded" && input.optimize !== "dev" && !ltoEnabled(input);
}

/**
 * Run a compile in a folder below `unitDir` whose path no killed or failed build has used: C compilers can outlive their
 * build, and go on writing objects at the paths they were given, of older source too. The folder of the last good compile
 * is used again, for its objects. `.reusable` marks it, and deleting that file is what claims the folder.
 */
export async function inUnitDir(unitDir: string, compile: (dir: string) => Promise<void>): Promise<void> {
  const lock = await acquireArtifactLock(unitDir);
  try {
    let dir: string | undefined;
    for (const name of await readdir(unitDir).catch((): string[] => [])) {
      if (!name.startsWith("build-")) continue;
      const found = resolve(unitDir, name);
      const claimed = await unlink(resolve(found, ".reusable")).then(
        () => true,
        () => false,
      );
      if (claimed && !dir) dir = found;
      // A compiler that still writes there can make this fail; the next build tries again.
      else await rm(found, { recursive: true, force: true }).catch(() => {});
    }
    dir ??= resolve(unitDir, `build-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    await compile(dir);
    await writeFile(resolve(dir, ".reusable"), "");
  } finally {
    dropLock(lock);
  }
}

type NativeSteps = { sqlite: typeof ensureSqliteObject; bearssl: typeof ensureBearssl };

/**
 * SQLite and BearSSL for a build, side by side when both are needed. A failure in one waits for the other to end: the CLI
 * exits on the error, and a step still running would leave its cache lock behind and its compiler running.
 */
export async function nativeInputs(
  input: { embedded: boolean; subtle: boolean; target: BuildTarget; zigBin: string | undefined },
  steps: NativeSteps = { sqlite: ensureSqliteObject, bearssl: ensureBearssl },
): Promise<{ sqliteObject: string | null; tls: Awaited<ReturnType<typeof ensureBearssl>> | null }> {
  const { embedded, subtle, target, zigBin } = input;
  if (!embedded) return { sqliteObject: null, tls: subtle ? await steps.bearssl({ target, zigBin }) : null };
  const [sqlite, tls] = await Promise.allSettled([steps.sqlite({ target, zigBin }), steps.bearssl({ target, zigBin })]);
  if (sqlite.status === "rejected") throw sqlite.reason;
  if (tls.status === "rejected") throw tls.reason;
  return { sqliteObject: sqlite.value, tls: tls.value };
}

/** Compile `sprout.generated.js` in a folder of `inUnitDir`, and copy it to `unitDir` once that succeeded. */
export async function compileUnits(
  unitDir: string,
  compileAt: (generatedPath: string) => Promise<void>,
): Promise<void> {
  await inUnitDir(unitDir, async (dir) => {
    const generated = resolve(dir, "sprout.generated.js");
    await compileAt(generated);
    await cp(generated, resolve(unitDir, "sprout.generated.js"));
  });
}

/**
 * Write the wrapped module a build would compile, at the same path, and stop.
 *
 * Runs every check `buildArtifact` runs before compiling, then hands
 * `compileSprout` `emitOnly`: no Zig, SQLite, BearSSL, Porffor or uWebSockets
 * is acquired, nothing is compiled, and no artifact directory is written.
 */
export async function emitGenerated(input: BuildInput): Promise<{ generatedPath: string }> {
  const { bindings, bakedAssets, versionMetadata, generatedSource } = await prepareBuild(input);
  const unitDir = unitDirFor(input);
  const generatedPath = input.generatedPath ?? resolve(unitDir, "sprout.generated.js");
  // Two emits write the same file.
  const unitLock = input.generatedPath ? null : await acquireArtifactLock(unitDir);
  try {
    await compileSprout({
      sourcePath: input.sourcePath,
      generatedPath,
      generatedSource,
      outPath: resolve(unitDir, "sprout"),
      vars: input.config.vars ?? {},
      bindings,
      target: input.target,
      compatibilityDate: input.config.compatibility_date,
      transport: input.transport,
      appName: input.config.name,
      assets: bakedAssets,
      optimize: input.optimize,
      lto: input.lto,
      versionMetadata,
      emitOnly: true,
    });
  } finally {
    if (unitLock) dropLock(unitLock);
  }
  return { generatedPath };
}

/**
 * Cross-compile a handler into a linux-x86_64 native-fetch server binary with
 * Porffor + Zig — no Docker. The binary is not run here (the build host may not
 * be linux); the control plane starts it once on deploy and rejects it if it
 * does not come up.
 */
type PreparedBuild = Awaited<ReturnType<typeof prepareBuild>>;

async function compileCacheKey(input: BuildInput, prepared: PreparedBuild): Promise<string> {
  const { generatedSource, target, embedded, subtle, host } = prepared;
  return digest(
    JSON.stringify({
      generatedSource,
      target,
      optimize: input.optimize ?? "release",
      // a non-LTO link is a different binary from the release one
      lto: ltoEnabled({ ...input, target }),
      appUnit: keepsRuntimeObjects(input),
      toolchain: toolchainStamp(),
      toolchainPackageVersion,
      porffor: [PORFFOR_A28_COMMIT_FULL, PORFFOR_A28_ARCHIVE_SHA256],
      // the channel is the compiler, server and prelude shape (compile.ts porfforChannel)
      channel: porfforChannel(),
      // the channel's own inputs: the patched tree, the vendored server sources, the shim pass, the bridge, the build recipe, LTO
      channelInputs: [A21_STANDALONE_FINGERPRINT, process.env.SPROUTBOAT_FLTO ?? ""],
      native: embedded ? [sqliteStamp(), bearsslStamp()] : subtle ? [bearsslStamp()] : [],
      integration: await integrationIdentity(),
      // a host binary comes from this machine's C compiler, so a different compiler is a different binary
      hostCompiler: host ? await hostCompilerIdentity() : null,
    }),
  ).slice("sha256:".length);
}

/** The key a build looks up in `.sproutboat/compile-cache`: tests seed an entry with it to exercise cache hits. */
export async function buildCacheKey(input: BuildInput): Promise<string> {
  return compileCacheKey(input, await prepareBuild(input));
}

export async function buildArtifact(input: BuildInput): Promise<BuildOutput> {
  const prepared = await prepareBuild(input);
  const {
    sourceHash,
    target,
    embedded,
    subtle,
    host,
    bindings,
    assetDir,
    assetManifest,
    bakedAssets,
    builtAt,
    versionId,
    versionMetadata,
    generatedSource,
  } = prepared;
  const compileKey = await compileCacheKey(input, prepared);
  const artifactId = versionMetadata
    ? versionId
    : digest(JSON.stringify({ compileKey, config: input.config, assets: assetManifest })).slice("sha256:".length, 24);
  const artifactDir = input.outputDirectory ?? resolve(input.projectDir, ".sproutboat/dist", artifactId);
  const sproutPath = resolve(artifactDir, "sprout");
  const artifactLock = await acquireArtifactLock(artifactDir);
  try {
    await mkdir(artifactDir, { recursive: true });

    let runtimeUnits: RuntimeUnits | undefined;
    const store = keepsRuntimeObjects(input) ? objectStore() : undefined;
    const compile = async (outPath: string) => {
      // Acquire native inputs only after a cache miss. A host build never needs
      // the cross-compiler; embedded builds link SQLite and BearSSL as well.
      const zigBin = host ? undefined : await ensureZig();
      const { sqliteObject, tls } = await nativeInputs({ embedded, subtle, target, zigBin });
      const unitDir = unitDirFor(input);
      const compileAt = async (generatedPath: string) => {
        runtimeUnits = await compileSprout({
          sourcePath: input.sourcePath,
          generatedPath,
          generatedSource,
          outPath,
          vars: input.config.vars ?? {},
          bindings,
          zigBin,
          target: input.target,
          compatibilityDate: input.config.compatibility_date,
          transport: input.transport,
          appName: input.config.name,
          assets: bakedAssets,
          // Without TLS (broker), the trust anchors are not wanted: only crypto.subtle uses the library.
          extraLink: [
            ...(sqliteObject ? [sqliteObject] : []),
            ...(tls ? (embedded ? tls.objects : tls.objects.slice(0, -1)) : []),
          ],
          extraCflags: tls ? ["-I", tls.includeDir] : [],
          optimize: input.optimize,
          lto: input.lto,
          versionMetadata,
          launch: PORFFOR_LAUNCH,
          objectStore: store,
        });
      };
      if (input.generatedPath) await compileAt(input.generatedPath);
      else await compileUnits(unitDir, compileAt);
      if (runtimeUnits?.compiled) await pruneObjects(objectStoreRoot(), OBJECT_STORE_LIMIT);
    };
    let compileCache: BuildOutput["compileCache"] = "bypass";
    const compileStartedAt = performance.now();
    if (
      !input.reuseSproutPath &&
      input.optimize !== "dev" &&
      !input.outputDirectory &&
      !versionMetadata &&
      !process.env.SPROUTBOAT_PORFFOR_DIR &&
      !process.env.SPROUTBOAT_ZIG &&
      !process.env.SPROUTBOAT_UWS_TARBALL &&
      !process.env.SPROUTBOAT_BUILD_UWS_FROM_SOURCE &&
      !process.env.PORFFOR_VERSION
    ) {
      compileCache = await compileCached(
        resolve(input.projectDir, ".sproutboat/compile-cache"),
        compileKey,
        sproutPath,
        compile,
      );
    } else {
      const candidate = resolve(artifactDir, `.sprout-${randomUUID()}`);
      try {
        if (input.reuseSproutPath) await cp(input.reuseSproutPath, candidate);
        else await compile(candidate);
        await rename(candidate, sproutPath);
      } finally {
        await rm(candidate, { force: true });
      }
    }
    const compileMs = Math.round(performance.now() - compileStartedAt);

    const sprout = await readFile(sproutPath);
    const manifest: ArtifactManifest & { compileMs: number } = {
      schemaVersion: ARTIFACT_SCHEMA_VERSION,
      project: input.config.name,
      // An arm64 binary is never deployable (the platform runs x86_64), so its manifest says what it is.
      target: host ? hostTarget() : target === "linux-arm64" ? target : DEPLOY_TARGET,
      runtime: RUNTIME,
      capabilityProfile: CAPABILITY_PROFILE,
      porfforVersion: porfforVersion(porfforChannel()),
      esbuildVersion: esbuildVersion(),
      buildImage: toolchainStamp(),
      compatibilityDate: input.config.compatibility_date,
      sourceHash,
      binaryHash: digest(sprout),
      binarySize: (await stat(sproutPath)).size,
      compileMs,
      builtAt,
    };
    await writeFile(resolve(artifactDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    // Bindings live beside the manifest, not in it: the artifact manifest schema is
    // frozen at v2. The control plane reads this to configure the per-deployment
    // broker (KV / D1 / R2 / queue names, secret names, cron schedules, Durable
    // Object classes). Written even when empty: its presence is what gives a
    // deployment a broker, and fetch() needs one with no binding (#174).
    await writeFile(resolve(artifactDir, "bindings.json"), `${JSON.stringify(bindings, null, 2)}\n`);

    // Static assets: copy the directory next to the artifact and record a manifest
    // the edge serves from directly (assets-first) and the broker reads for
    // `env.<ASSETS>.fetch()`.
    if (assetDir && assetManifest) {
      const outDir = resolve(artifactDir, "assets");
      await rm(outDir, { recursive: true, force: true });
      await cp(assetDir, outDir, { recursive: true });
      if (JSON.stringify(walkAssets(outDir)) !== JSON.stringify(assetManifest.files)) {
        throw new Error("assets changed during the build; retry after the asset build finishes");
      }
      await writeFile(resolve(artifactDir, "assets.json"), `${JSON.stringify(assetManifest, null, 2)}\n`);
    } else {
      await rm(resolve(artifactDir, "assets.json"), { force: true });
      await rm(resolve(artifactDir, "assets"), { recursive: true, force: true });
    }
    return { artifactDir, manifest, compileCache, compileMs, runtimeUnits };
  } finally {
    dropLock(artifactLock);
  }
}
