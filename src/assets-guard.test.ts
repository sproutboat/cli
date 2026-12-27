import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetsRefusal, buildLeftovers, servedWith } from "./assets-guard";
import { emitGenerated } from "./build";
import { CloudError } from "./cloud";
import { buildAssetBundle } from "./cloud-deploy";
import { createHostIo } from "./host-output";
import { localHostBuild, type HostCompile } from "./host-local-build";
import { HOST_BUILD_DIR, hostAssetsRefusal } from "./host-stage";
import { makeStamp } from "./host-stamp";
import { buildStandalone } from "./standalone-build";

const MAIN = join(import.meta.dir, "main.ts");
let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "assets-guard-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A project whose assets are in `assets` (created with an index.html), plus whatever `files` adds, relative to the project. */
function project(label: string, assets: string, files: string[] = []): string {
  const dir = join(root, label);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "index.js"), "export default { fetch: () => new Response('hi') };\n");
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: label,
      main: "src/index.js",
      compatibility_date: "2026-11-18",
      assets: { directory: assets },
    }),
  );
  mkdirSync(join(dir, assets), { recursive: true });
  writeFileSync(join(dir, assets, "index.html"), "hi\n");
  for (const file of files) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), "x\n");
  }
  return dir;
}

/** What 0.80.0's local build for deploy --host left in dist/ when dist/ was the assets folder. */
const OLD_HOST_BUILD = ["dist/module.so", "dist/build.json", "dist/wrangler.jsonc", "dist/inputs"];

describe("what a server of the assets folder serves", () => {
  test("the folder itself and what is under it, not a sibling or a parent", () => {
    const dir = project("served", "dist");
    expect(servedWith(join(dir, "dist"), join(dir, "dist"))).toBe(true);
    expect(servedWith(join(dir, "dist"), join(dir, "dist", "module.so"))).toBe(true);
    expect(servedWith(join(dir, "dist", "sub"), join(dir, "dist"))).toBe(false);
    expect(servedWith(join(dir, "dist"), join(dir, "dist-other"))).toBe(false);
    expect(servedWith(join(dir, "dist"), join(dir, "..dist"))).toBe(false);
    expect(servedWith(dir, join(dir, ".sproutboat", "dev"))).toBe(true);
  });

  test("through symlinks either way, also to paths not made yet", () => {
    const dir = project("served-links", "public");
    symlinkSync(join(dir, "public"), join(dir, "dist"));
    expect(servedWith(join(dir, "public"), join(dir, "dist", "module.so"))).toBe(true);
    symlinkSync(join(dir, "public"), join(dir, "site"));
    expect(servedWith(join(dir, "site"), join(dir, "public", "out", "module.so"))).toBe(true);
  });
});

describe("an assets folder that holds what a build wrote", () => {
  test("module.so with what 0.80.0 wrote beside it is named, file by file", () => {
    const dir = project("leftovers", "dist", OLD_HOST_BUILD);
    expect(buildLeftovers(join(dir, "dist"))).toEqual(["module.so", "build.json", "wrangler.jsonc", "inputs"]);
    expect(assetsRefusal(dir, "dist")).toContain(
      'assets.directory "dist" holds module.so, build.json, wrangler.jsonc, inputs',
    );
  });

  test("a build.json or wrangler.jsonc of the site's own, with no module, is not a leftover", () => {
    const dir = project("own-files", "dist", ["dist/build.json", "dist/wrangler.jsonc"]);
    expect(buildLeftovers(join(dir, "dist"))).toEqual([]);
    expect(assetsRefusal(dir, "dist")).toBeUndefined();
  });

  test('"." holds the project\'s .sproutboat/, which is refused, whether it exists yet or not', () => {
    const dir = project("dot", ".");
    expect(assetsRefusal(dir, ".")).toContain("holds .sproutboat/");
    mkdirSync(join(dir, ".sproutboat", "dev"), { recursive: true });
    expect(assetsRefusal(dir, ".")).toContain("holds .sproutboat/");
    expect(assetsRefusal(project("sub", "dist/sub"), "dist/sub")).toBeUndefined();
  });
});

describe("deploy --host", () => {
  test("the local build goes to a folder no assets folder --host takes can hold", () => {
    for (const assets of ["dist", "dist/sub", "dist/client", "public", "build/client"]) {
      const dir = project(`host-${assets.replaceAll("/", "-")}`, assets);
      expect(hostAssetsRefusal(dir, assets)).toBeUndefined();
      expect(servedWith(join(dir, assets), join(dir, HOST_BUILD_DIR, "module.so"))).toBe(false);
    }
    expect(HOST_BUILD_DIR.startsWith(".sproutboat/")).toBe(true);
  });

  test("the local build writes module.so, build.json and the wrangler file outside dist/, and the release takes dist/ as it was", async () => {
    const dir = project("host-local", "dist");
    // Writes what the kit writes into the --out it is given, as the kit does.
    const outs: string[] = [];
    const compile: HostCompile = async (_from, args) => {
      const out = args[args.indexOf("--out") + 1]!;
      outs.push(out);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "module.so"), "module\n");
      writeFileSync(join(out, "wrangler.jsonc"), "{}\n");
      writeFileSync(join(out, "inputs"), "");
      writeFileSync(join(out, ".module-cache.json"), "{}\n");
      writeFileSync(
        join(out, "build.json"),
        JSON.stringify({ schema: 1, name: "host-local", vars: { env: [], baked: {} } }),
      );
    };
    const io = createHostIo({ verbosity: "quiet", color: false }, { out: () => {}, err: () => {} });
    const build = localHostBuild({ projectDir: dir, directory: dir, assets: "dist", io, compile });
    for (const round of [1, 2]) {
      const source = await build("2026.12.25", makeStamp(undefined, new Date()), "x64", undefined);
      expect(outs.at(-1), `round ${round}`).toBe(join(dir, HOST_BUILD_DIR));
      expect(source.buildDir).toBe(join(dir, HOST_BUILD_DIR));
      expect(source.project).toEqual({ dir, paths: ["dist"] });
      expect(readdirSync(join(dir, "dist")).sort()).toEqual(["index.html"]);
      expect(JSON.parse(readFileSync(join(dir, HOST_BUILD_DIR, "build.json"), "utf8")).deploy).toBeDefined();
    }
  });

  test("an assets folder that leads into the build folder through a symlink is refused", () => {
    const dir = project("host-link", "public");
    rmSync(join(dir, "public"), { recursive: true });
    mkdirSync(join(dir, HOST_BUILD_DIR), { recursive: true });
    symlinkSync(join(dir, HOST_BUILD_DIR), join(dir, "public"));
    expect(hostAssetsRefusal(dir, "public")).toContain(`leads into ${HOST_BUILD_DIR}`);
  });

  test("the files an earlier deploy left in dist/ stop the deploy before the box is reached", async () => {
    const dir = project("host-cli", "dist", OLD_HOST_BUILD);
    const child = Bun.spawn(
      [process.execPath, MAIN, "deploy", dir, "--host", "nobody@sproutboat-test.invalid", "--build", "local"],
      {
        cwd: root,
        // No ssh on PATH: a deploy that went on to reach the box fails on that instead.
        env: { ...process.env, PATH: "/nonexistent", NO_COLOR: "1", SPROUTBOAT_NO_UPDATE_CHECK: "1" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code, stdout + stderr).toBe(1);
    expect(stderr).toContain('assets.directory "dist" holds module.so, build.json, wrangler.jsonc, inputs');
    expect(stderr).toContain("Delete them");
  }, 30_000);
});

describe("builds and Cloud deploys", () => {
  test("a Cloud deploy does not upload what a sproutd build left in the assets folder", () => {
    const dir = project("cloud", "dist", OLD_HOST_BUILD);
    expect(() => buildAssetBundle(dir, { directory: "dist" })).toThrow(CloudError);
    expect(() => buildAssetBundle(dir, { directory: "dist" })).toThrow(/holds module\.so/);
    rmSync(join(dir, "dist", "module.so"));
    expect(Object.keys(JSON.parse(buildAssetBundle(dir, { directory: "dist" }).manifestText).files)).toContain(
      "/build.json",
    );
  });

  test('a Cloud deploy of assets "." does not upload .sproutboat/', () => {
    const dir = project("cloud-dot", ".", [".sproutboat/dev/kv/DATA/key"]);
    expect(() => buildAssetBundle(dir, { directory: "." })).toThrow(/holds \.sproutboat\//);
  });

  test("a build refuses the same folders before it compiles", async () => {
    const dir = project("build", "dist", OLD_HOST_BUILD);
    const input = {
      projectDir: dir,
      sourcePath: join(dir, "src", "index.js"),
      config: { name: "build", main: "src/index.js", compatibility_date: "2026-11-18", assets: { directory: "dist" } },
    };
    await expect(emitGenerated(input)).rejects.toThrow(/holds module\.so/);
    const dot = project("build-dot", ".");
    await expect(
      emitGenerated({
        ...input,
        projectDir: dot,
        sourcePath: join(dot, "src", "index.js"),
        config: { ...input.config, assets: { directory: "." } },
      }),
    ).rejects.toThrow(/holds \.sproutboat\//);
  });

  test("build --standalone does not write its binary into the assets folder", async () => {
    for (const assets of ["dist", "."]) {
      const dir = project(`standalone-${assets === "." ? "dot" : assets}`, assets);
      await expect(
        buildStandalone({
          projectDir: dir,
          sourcePath: join(dir, "src", "index.js"),
          config: {
            name: "app",
            main: "src/index.js",
            compatibility_date: "2026-11-18",
            assets: { directory: assets },
          },
        }),
      ).rejects.toThrow(/writes the binary to dist\/app, which is in assets\.directory/);
      expect(existsSync(join(dir, "dist", "app"))).toBe(false);
      expect(readdirSync(join(dir, assets)).includes(".sproutboat")).toBe(false);
    }
  });
});

test("an .assetsignore that no line could match in is a refusal, with the same words for every command", () => {
  const dir = mkdtempSync(join(root, "utf16-"));
  mkdirSync(join(dir, "public"));
  writeFileSync(join(dir, "public", ".assetsignore"), Buffer.from("﻿secret.txt\n", "utf16le"));
  expect(assetsRefusal(dir, "public")).toContain("save it as UTF-8");
});
