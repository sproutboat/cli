/**
 * The local build of `deploy --host`: the kit compiles the staged project (or the project, for an assets-only one) into
 * HOST_BUILD_DIR, and the release takes module.so, the wrangler file and build.json from there and the assets from the project.
 * Up to CLI 0.80.0 it wrote into the project's dist/, and with the assets in dist/ the box served those files.
 */
import { existsSync } from "node:fs";
import { cp, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createCommandOutput, type CommandOutput } from "./command-output";
import { HostError, type UploadSource } from "./host-box";
import type { HostDeployDeps } from "./host-deploy";
import type { HostIo } from "./host-output";
import { HOST_BUILD_DIR } from "./host-stage";
import { KEPT_DIR, releaseRecord, withStamp } from "./host-stamp";
import { CLI_VERSION } from "./report";
import { readKitBuild, type SproutdKit } from "./sproutd-kit";

/** How `build --target sproutd` is run for a deploy: its report goes to `io`, and a failure is thrown, not printed. */
export type HostCompileSink = {
  io: CommandOutput;
  runIt: boolean;
  callerPrints: true;
  staged?: true;
  onKit: (kit: SproutdKit) => void;
  downloading: () => void;
};
export type HostCompile = (directory: string | undefined, args: string[], sink: HostCompileSink) => Promise<void>;

export function localHostBuild(input: {
  /** The project folder, and the directory argument as the user gave it (undefined: the current folder). */
  projectDir: string;
  directory: string | undefined;
  assets: string | undefined;
  io: HostIo;
  compile: HostCompile;
}): HostDeployDeps["build"] {
  const { projectDir, assets, io: hostIo } = input;
  const outDir = resolve(projectDir, HOST_BUILD_DIR);
  return async (kit, stamp, arch, staged): Promise<UploadSource> => {
    // The kit compiles what the box would: the staged project, with a copy of the assets beside it.
    if (staged !== undefined && assets !== undefined)
      await cp(resolve(projectDir, assets), resolve(staged.source.buildDir, assets), {
        recursive: true,
        verbatimSymlinks: true,
      });
    let used: SproutdKit | undefined;
    // The report of `build --target sproutd` is the detail of --verbose; the status line says it was built. No "run it" line: a
    // deploy is not run by hand.
    // The kit or its Zig is fetched on a first build, minutes of silence: one status line says so (once), the sizes stay in --verbose.
    let said = false;
    const sinkIo = createCommandOutput(
      { verbosity: "verbose", color: false },
      { out: (line) => hostIo.detail(line), err: (line) => hostIo.detail(line) },
    );
    const from = staged === undefined ? input.directory : staged.source.buildDir;
    await input.compile(from, ["--kit", kit, "--arch", arch, "--out", outDir], {
      io: sinkIo,
      runIt: false,
      callerPrints: true,
      staged: staged === undefined ? undefined : true,
      onKit: (resolved) => {
        used = resolved;
      },
      downloading: () => {
        if (said) return;
        said = true;
        hostIo.step("wait", "first build", "downloading the toolchain");
      },
    });
    // The kit writes the daemon's copy of the wrangler file as wrangler.jsonc whatever the project's was (a wrangler.toml
    // becomes its JSON form, a wrangler.json is removed from the folder), and that is the file the release carries.
    const written = "wrangler.jsonc";
    if (!existsSync(resolve(outDir, written))) throw new HostError(`the build did not write ${written} into ${outDir}`);
    const built = await readKitBuild(outDir);
    // The release's build.json says which commit it was, when, what built it and what it keeps; sproutd ignores the key.
    const record = releaseRecord(stamp, {
      cli: CLI_VERSION,
      sproutd: used?.manifest.version,
      abi: used?.manifest.abi,
      bundle: staged?.bundle ?? null,
    });
    const buildJson = resolve(outDir, "build.json");
    await writeFile(buildJson, withStamp(await readFile(buildJson, "utf8"), record));
    return {
      buildDir: outDir,
      files: ["module.so", written, "build.json"],
      moduleSha: built.moduleSha,
      bundleSha: staged?.bundle.sha256,
      stamp: record,
      project: assets === undefined ? undefined : { dir: projectDir, paths: [assets] },
      bundle: staged === undefined ? undefined : { dir: staged.source.buildDir, paths: [KEPT_DIR] },
    };
  };
}
