import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { locateProject } from "./global-flags";
import { BuildFailed, HostError, Reported, type CompileResult, type TarSource, type UploadSource } from "./host-box";
import {
  BUILD_MIN_MIB,
  boxBuildBlocker,
  chooseBuild,
  deployToHost,
  type HostDeployInput,
  type StagedProject,
} from "./host-deploy";
import { FakeBox, GOOD_INFO, fakeClock } from "./host-fake";
import { createHostIo, type Verbosity } from "./host-output";
import {
  projectBlocksBoxBuild,
  stagedNameClash,
  stagedWrangler,
  tomlBlocker,
  tomlToJsonc,
  withBundledMain,
} from "./host-stage";
import { bundleRecord } from "./host-stamp";
import { CLI_VERSION } from "./report";

const LOCAL: UploadSource = {
  buildDir: "/tmp/dist",
  files: ["module.so", "wrangler.jsonc", "build.json"],
  moduleSha: "ab".repeat(32),
};
const STAGED: TarSource = {
  buildDir: "/tmp/stage",
  files: ["wrangler.jsonc", "worker.js", ".sproutboat/bundle"],
};
const BUNDLE = bundleRecord({ main: "worker.js", wrangler: "wrangler.jsonc", sha256: "ef".repeat(32) });

describe("where the build runs", () => {
  test("the box, when it has the compiler, systemd-run and the memory; the cap leaves room for the daemon", () => {
    expect(boxBuildBlocker(GOOD_INFO)).toBeUndefined();
    expect(chooseBuild(GOOD_INFO, {})).toEqual({ mode: "box", capMiB: 3072 });
    expect(chooseBuild({ ...GOOD_INFO, memAvailableMiB: 2000 }, {})).toEqual({
      mode: "box",
      capMiB: 1488,
    });
    expect(chooseBuild({ ...GOOD_INFO, memAvailableMiB: BUILD_MIN_MIB }, {})).toEqual({ mode: "box", capMiB: 1024 });
  });

  test("here, with the reason, when the box cannot compile", () => {
    const why = (info: Partial<typeof GOOD_INFO>) => chooseBuild({ ...GOOD_INFO, ...info }, {});
    expect(why({ compiler: false })).toEqual({
      mode: "local",
      why: "serve-only install",
    });
    expect(why({ compiler: false, bin: undefined, buildRoot: undefined }).why).toBe("install layout not recognised");
    expect(why({ systemdRun: false }).why).toBe("no systemd-run on the box");
    expect(why({ memAvailableMiB: 1200 }).why).toBe("1.2 GiB free, needs 1.5 GiB");
    expect(why({ memLimitMiB: 1024 }).why).toBe("1.0 GiB free, needs 1.5 GiB");
    expect(why({ memAvailableMiB: undefined }).why).toBe("cannot read the box's free memory");
  });

  test("--build local and --kit build here without a word; --build box with either is an error", () => {
    expect(chooseBuild(GOOD_INFO, { build: "local" })).toEqual({
      mode: "local",
    });
    expect(chooseBuild({ ...GOOD_INFO, compiler: false }, { build: "local" })).toEqual({ mode: "local" });
    expect(chooseBuild(GOOD_INFO, { kit: "2026.12.14" })).toEqual({
      mode: "local",
    });
    expect(() => chooseBuild(GOOD_INFO, { build: "box", kit: "2026.12.14" })).toThrow("cannot be combined with --kit");
  });

  test("--build box on a box that cannot compile says why", () => {
    expect(() => chooseBuild({ ...GOOD_INFO, compiler: false }, { build: "box" })).toThrow(
      "--build box: this box cannot compile: serve-only install",
    );
  });

  test("a project the box cannot compile is built here, and --build box refuses it", () => {
    expect(chooseBuild(GOOD_INFO, { localOnly: "assets-only project" })).toEqual({
      mode: "local",
      why: "assets-only project",
    });
    expect(() =>
      chooseBuild(GOOD_INFO, {
        localOnly: "assets-only project",
        build: "box",
      }),
    ).toThrow("assets-only project");
    expect(projectBlocksBoxBuild({ assetsOnly: true, assets: undefined })).toBe("assets-only project");
    expect(projectBlocksBoxBuild({ assetsOnly: false, assets: "dist/static" })).toBe("assets folder is dist/");
    expect(projectBlocksBoxBuild({ assetsOnly: false, assets: "public" })).toBeUndefined();
  });

  test("an assets folder named like a file of the staged project is refused, other names are not", () => {
    expect(stagedNameClash("worker.js", "wrangler.jsonc")).toContain("(worker.js)");
    expect(stagedNameClash("wrangler.json/x", "wrangler.json")).toContain("(wrangler.json)");
    expect(stagedNameClash("dist", "wrangler.jsonc")).toBeUndefined();
    expect(stagedNameClash(undefined, "wrangler.jsonc")).toBeUndefined();
  });
});

describe("the wrangler file the box compiles", () => {
  test("main points at the bundle, and the comments and the other keys stay as they are", () => {
    const text = `{\n  // the app\n  "name": "hello",\n  "main": "src/index.ts",\n  "compatibility_date": "2026-11-22",\n}\n`;
    expect(withBundledMain(text)).toBe(
      `{\n  // the app\n  "name": "hello",\n  "main": "worker.js",\n  "compatibility_date": "2026-11-22",\n}\n`,
    );
  });

  test("a file without main gets one", () => {
    expect(JSON.parse(withBundledMain('{"name":"hello"}'))).toEqual({
      name: "hello",
      main: "worker.js",
    });
  });
});

describe("a wrangler.toml project", () => {
  const toml = [
    "# the app",
    'name = "tomlhello"',
    'main = "src/index.ts"',
    'compatibility_date = "2026-11-22"',
    "",
    "[vars]",
    'GREETING = "hello from toml"',
    "",
    "[[kv_namespaces]]",
    'binding = "KV"',
    'id = "kv_07eda0cba339cb78383f6b8d"',
    "",
    "[env.production]",
    'name = "tomlhello-prod"',
    "",
  ].join("\n");

  test("is staged as the wrangler.jsonc the kit writes for it: the same tables as JSON, main on the bundle", () => {
    const staged = stagedWrangler("wrangler.toml", toml);
    expect(staged.name).toBe("wrangler.jsonc");
    expect(JSON.parse(staged.text)).toEqual({
      name: "tomlhello",
      main: "worker.js",
      compatibility_date: "2026-11-22",
      vars: { GREETING: "hello from toml" },
      kv_namespaces: [{ binding: "KV", id: "kv_07eda0cba339cb78383f6b8d" }],
      env: { production: { name: "tomlhello-prod" } },
    });
  });

  test("Wrangler's order decides which file there is: a wrangler.jsonc beside the toml is the one staged", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-toml-order-"));
    try {
      writeFileSync(join(dir, "wrangler.toml"), toml);
      expect(locateProject(undefined, undefined, dir).configPath).toBe(join(dir, "wrangler.toml"));
      writeFileSync(join(dir, "wrangler.jsonc"), '{ "name": "from-jsonc", "main": "src/index.ts" }');
      const found = locateProject(undefined, undefined, dir);
      expect(basename(found.configPath)).toBe("wrangler.jsonc");
      expect(stagedWrangler(basename(found.configPath), readFileSync(found.configPath, "utf8")).name).toBe(
        "wrangler.jsonc",
      );
      writeFileSync(join(dir, "wrangler.json"), '{ "name": "from-json", "main": "src/index.ts" }');
      expect(basename(locateProject(undefined, undefined, dir).configPath)).toBe("wrangler.json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a project without main gets one, and the JSON projects keep their name and comments", () => {
    expect(JSON.parse(tomlToJsonc('name = "x"\n', "wrangler.toml"))).toEqual({ name: "x", main: "worker.js" });
    const jsonc = '{\n  // note\n  "name": "x",\n  "main": "src/a.ts"\n}\n';
    expect(stagedWrangler("wrangler.jsonc", jsonc)).toEqual({ name: "wrangler.jsonc", text: withBundledMain(jsonc) });
    expect(stagedWrangler("wrangler.json", jsonc).name).toBe("wrangler.json");
  });

  test("a TOML date, which JSON would turn into a string, and invalid TOML are refused with where", () => {
    expect(() => tomlToJsonc('name = "x"\ncompatibility_date = 2026-11-22\n', "wrangler.toml")).toThrow(
      "`compatibility_date` is a TOML date or time value",
    );
    expect(() => tomlToJsonc('name = "x"\n[vars]\nWHEN = 2026-11-22T10:00:00Z\n', "wrangler.toml")).toThrow(
      "`vars.WHEN` is a TOML date or time value",
    );
    expect(() => tomlToJsonc("name = ", "wrangler.toml")).toThrow("wrangler.toml is not valid TOML");
  });

  test("needs a sproutd whose kit reads it: 2026.12.14 on; older says so; a folder or a label is left to the kit", () => {
    expect(tomlBlocker("2026.12.14")).toBeUndefined();
    expect(tomlBlocker("2026.12.14-rc.1")).toBeUndefined();
    expect(tomlBlocker("2026.12.20")).toBeUndefined();
    expect(tomlBlocker("2027.01.05.2")).toBeUndefined();
    expect(tomlBlocker("2026.12.10.2")).toContain("sproutd 2026.12.10.2 cannot read wrangler.toml");
    expect(tomlBlocker("2026.11.30")).toContain("2026.12.14 is the first that does");
    expect(tomlBlocker("/opt/sproutd-kit")).toBeUndefined();
    expect(tomlBlocker(undefined)).toBeUndefined();
  });
});

function setup(options: { verbosity?: Verbosity; info?: Partial<typeof GOOD_INFO>; noStage?: true } = {}) {
  const box = new FakeBox();
  box.info = { ...GOOD_INFO, ...options.info };
  const clock = fakeClock();
  const lines: string[] = [];
  const io = createHostIo(
    { verbosity: options.verbosity ?? "normal", color: false },
    { out: (line) => lines.push(line), err: (line) => lines.push(line) },
  );
  const events: string[] = [];
  const input: HostDeployInput = {
    host: "me@box",
    name: "app",
    force: false,
    dryRun: false,
    wait: true,
    probePath: "/",
    required: [],
  };
  const deploy = (overrides: Partial<HostDeployInput> = {}, assets?: string) => {
    clock.sleep(60_000);
    return deployToHost(
      { ...input, ...overrides },
      {
        box,
        io,
        clock,
        build: async (kit, _stamp, _arch, staged) => {
          events.push(`build ${kit}${staged === undefined ? " (no stage)" : ""}`);
          return LOCAL;
        },
        stage: async (): Promise<StagedProject | undefined> => {
          if (options.noStage) return undefined;
          events.push("stage");
          return {
            source: {
              ...STAGED,
              project: assets === undefined ? undefined : { dir: "/p", paths: [assets] },
            },
            bundle: BUNDLE,
            dispose: async () => void events.push("dispose"),
          };
        },
      },
    );
  };
  return { box, clock, lines, events, deploy };
}

const refused = (code: number): CompileResult => ({
  status: "failed",
  code,
  log: ["refused: handler: no default export"],
});

describe("a toml project on a box", () => {
  test("is refused before anything is built or copied when the box's sproutd is older than the one that reads it", async () => {
    const { box, events, deploy } = setup({ info: { version: "2026.12.10.2" } });
    await expect(deploy({ toml: true })).rejects.toThrow("sproutd 2026.12.10.2 cannot read wrangler.toml");
    expect(events).toEqual([]);
    expect(box.calls.some((call) => /^(stage|compile|upload|switchTo)/.test(call))).toBe(false);
  });

  test("builds on a current box, here or there; --kit names the kit that decides when the build is local", async () => {
    const { deploy, events } = setup();
    expect(await deploy({ toml: true })).toMatchObject({ status: "deployed" });
    expect(events).toEqual(["stage", "dispose"]);
    const local = setup({ info: { version: "2026.12.10.2" } });
    await expect(local.deploy({ toml: true, kit: "2026.12.14" })).resolves.toMatchObject({ status: "deployed" });
    expect(local.events).toEqual(["stage", "build 2026.12.14", "dispose"]);
    const old = setup();
    await expect(old.deploy({ toml: true, kit: "2026.12.10.2" })).rejects.toThrow("cannot read wrangler.toml");
  });
});

describe("a deploy that builds on the box", () => {
  test("is the default: the project is staged and compiled there, no module is uploaded, the same switch and health check follow", async () => {
    const { box, lines, events, deploy } = setup();
    const outcome = await deploy({}, "public");
    expect(outcome).toMatchObject({ status: "deployed", exitCode: 0 });
    expect(events).toEqual(["stage", "dispose"]);
    expect(box.calls.filter((call) => /^(stage|compile|cleanBuild|upload|switchTo|reload)/.test(call))).toEqual([
      "stage",
      "compile",
      "cleanBuild",
      `switchTo ${outcome.release}`,
      "reload",
    ]);
    expect(box.compiles[0]).toMatchObject({
      name: "app",
      release: outcome.release,
      capMiB: 3072,
      assets: ["public"],
    });
    expect(lines).toEqual([
      "app → me@box (sproutd 2026.12.20)",
      "✓ built            on box · 0.0 s",
      `✓ release          ${outcome.release}`,
      "✓ health check     5/5 requests ok",
      `✓ live             ${outcome.release} · deployed now`,
    ]);
    expect(box.openLocks).toBe(0);
  });

  test("says a first build downloads the toolchain, before the compile, when the box's cache has no kit", async () => {
    const { lines, deploy } = setup({ info: { kitCached: false } });
    await deploy();
    expect(lines.slice(0, 3)).toEqual([
      "app → me@box (sproutd 2026.12.20)",
      "… first build      downloading the toolchain",
      "✓ built            on box · 0.0 s",
    ]);
  });

  test("-q prints the last line only; --verbose adds the stage, the sproutd log and the module's sha256", async () => {
    const quiet = setup({ verbosity: "quiet" });
    const done = await quiet.deploy();
    expect(quiet.lines).toEqual([`✓ live             ${done.release} · deployed now`]);
    const loud = setup({ verbosity: "verbose" });
    loud.box.nextCompile = {
      status: "built",
      sha: "cd".repeat(32),
      log: ["sproutd: compiled app in 7 s"],
    };
    await loud.deploy();
    expect(loud.lines).toContain("build     on the box (5.9 GiB free, memory cap 3072 MiB)");
    expect(loud.lines).toContain("sproutd   sproutd: compiled app in 7 s");
    expect(loud.lines).toContain(`module    sha256 ${"cd".repeat(32)}`);
    expect(loud.lines.some((line) => line.startsWith("stage     "))).toBe(true);
  });

  test("the build folder and the staged project are removed whatever the compile answers", async () => {
    for (const answer of [refused(1), refused(143), { status: "busy" } as const]) {
      const { box, events, deploy } = setup();
      box.nextCompile = answer;
      await deploy({}).catch(() => undefined);
      expect(box.calls).toContain("cleanBuild");
      expect(events).toContain("dispose");
      expect(box.openLocks).toBe(0);
    }
  });

  test("a compile the kit refuses fails with no fallback and the exit code of the compile (2 stays 2, 1 stays 1)", async () => {
    for (const code of [1, 2]) {
      const { box, lines, events, deploy } = setup();
      box.nextCompile = refused(code);
      const failure = deploy();
      await expect(failure).rejects.toBeInstanceOf(Reported);
      await expect(failure).rejects.toHaveProperty("exitCode", code);
      expect(lines).toEqual([
        "app → me@box (sproutd 2026.12.20)",
        `✗ built            on box: compile failed (exit ${code})`,
        "  refused: handler: no default export",
      ]);
      expect(events.some((event) => event.startsWith("build "))).toBe(false);
      expect(box.calls.some((call) => call.startsWith("switchTo"))).toBe(false);
    }
  });

  test("a build lock that stays taken, and a compile that wrote no module, are errors with no fallback", async () => {
    const busy = setup();
    busy.box.nextCompile = { status: "busy" };
    await expect(busy.deploy()).rejects.toHaveProperty("exitCode", 1);
    expect(busy.lines.at(-1)).toBe(
      "✗ built            on box: another build has held the box's build lock for 15 minutes",
    );
    const none = setup();
    none.box.nextCompile = { status: "no_module", log: [] };
    await expect(none.deploy()).rejects.toBeInstanceOf(Reported);
    expect(none.events.some((event) => event.startsWith("build "))).toBe(false);
  });

  test("a rolled-back deploy undoes a box build like a local one", async () => {
    const { box, lines, deploy } = setup();
    await deploy();
    box.nextBuild = "broken";
    const outcome = await deploy();
    expect(outcome).toMatchObject({ status: "rolled_back", exitCode: 1 });
    expect(lines.at(-1)).toMatch(/^↩ rolled back {6}serving /);
    expect(lines).toContain("✗ health check     3/3 requests failed");
  });

  test("the box is given the release record (CLI version and bundle) and the bundle's sha256 to check", async () => {
    const { box, lines, deploy } = setup({ verbosity: "verbose" });
    await deploy({});
    expect(box.compiles[0]?.stamp).toMatchObject({ cli: CLI_VERSION, bundle: BUNDLE });
    expect(box.compiles[0]?.bundleSha).toBe(BUNDLE.sha256);
    expect(lines).toContain(`bundle    sha256 ${BUNDLE.sha256}`);
  });

  test("a kept bundle that does not match is an error with no fallback", async () => {
    const { box, lines, events, deploy } = setup();
    box.nextCompile = { status: "bundle_changed", log: [] };
    await expect(deploy()).rejects.toHaveProperty("exitCode", 1);
    expect(lines.at(-1)).toBe("✗ built            on box: the bundle the release keeps is not the one that was sent");
    expect(events).toEqual(["stage", "dispose"]);
  });

  test("a build.json the box could not complete is a warning; the release still goes live", async () => {
    for (const [record, why] of [
      ["partial", "no sproutd version or ABI: the box's kit manifest was not read"],
      ["failed", "the box could not write the deploy record into it"],
    ] as const) {
      const { box, lines, deploy } = setup();
      box.nextCompile = { status: "built", sha: "cd".repeat(32), log: [], record };
      const outcome = await deploy();
      expect(outcome.exitCode).toBe(0);
      expect(lines[2]).toBe(`! build.json       ${why}`);
    }
  });

  test("--dry-run builds nothing, on the box or here", async () => {
    const { box, events, deploy } = setup({ verbosity: "verbose" });
    await deploy({ dryRun: true });
    expect(events).toEqual([]);
    expect(box.calls).not.toContain("stage");
  });
});

describe("a deploy that falls back to a local build", () => {
  const WARN = "! build on box     not possible: ";

  test("a serve-only box: one line says why, then the local build and the same copy", async () => {
    const { box, lines, events, deploy } = setup({ info: { compiler: false } });
    const outcome = await deploy();
    expect(lines).toEqual([
      "app → me@box (sproutd 2026.12.20)",
      `${WARN}serve-only install`,
      "✓ built            locally · 0.0 s",
      expect.stringMatching(/^✓ copied {11}\d{8}T\d{6}Z$/),
      "✓ health check     5/5 requests ok",
      `✓ live             ${outcome.release} · deployed now`,
    ]);
    expect(events).toEqual(["stage", "build 2026.12.20", "dispose"]);
    expect(box.calls).not.toContain("stage");
  });

  test("too little memory", async () => {
    const { lines, deploy } = setup({ info: { memAvailableMiB: 900 } });
    await deploy();
    expect(lines[1]).toBe(`${WARN}0.9 GiB free, needs 1.5 GiB`);
  });

  test("a compile the box killed with a signal (143 or 137) goes on locally, and the box is cleaned", async () => {
    for (const code of [143, 137]) {
      const { box, lines, events, deploy } = setup();
      box.nextCompile = refused(code);
      const outcome = await deploy();
      expect(outcome.exitCode).toBe(0);
      expect(lines.slice(1, 3)).toEqual([
        `! build on box     killed (exit ${code}), probably out of memory`,
        "✓ built            locally · 0.0 s",
      ]);
      expect(events).toEqual(["stage", "build 2026.12.20", "dispose"]);
      expect(box.calls.indexOf("cleanBuild")).toBeLessThan(box.calls.indexOf("upload"));
    }
  });

  test("a box with no systemd user scope", async () => {
    const { box, lines, deploy } = setup();
    box.nextCompile = { status: "no_scope", log: ["Failed to connect to bus"] };
    await deploy();
    expect(lines[1]).toBe(`${WARN}no systemd user scope`);
    expect(lines[2]).toBe("✓ built            locally · 0.0 s");
  });

  test("an assets-only project is built here, with the reason", async () => {
    const { lines, deploy } = setup();
    await deploy({ localOnly: "assets-only project" });
    expect(lines[1]).toBe(`${WARN}assets-only project`);
  });

  test("a project with no stage (assets-only) is built here from the project, with no bundle", async () => {
    const { box, events, deploy } = setup({ noStage: true });
    await deploy({ localOnly: "assets-only project" });
    expect(events).toEqual(["build 2026.12.20 (no stage)"]);
    expect(box.calls).not.toContain("stage");
  });

  test("-q leaves the warning out and keeps the last line", async () => {
    const { lines, deploy } = setup({
      verbosity: "quiet",
      info: { compiler: false },
    });
    const outcome = await deploy();
    expect(lines).toEqual([`✓ live             ${outcome.release} · deployed now`]);
  });

  test("a failed local build after the fallback keeps its exit code and does not touch the box's current", async () => {
    const { box, lines } = setup({ info: { compiler: false } });
    const failure = deployToHost(
      {
        host: "me@box",
        name: "app",
        force: false,
        dryRun: false,
        wait: true,
        probePath: "/",
        required: [],
      },
      {
        box,
        io: createHostIo(
          { verbosity: "normal", color: false },
          { out: (l) => lines.push(l), err: (l) => lines.push(l) },
        ),
        clock: fakeClock(),
        build: async () => {
          throw new BuildFailed("compile failed (exit 2)", ["kv: unknown binding"], 2);
        },
      },
    );
    await expect(failure).rejects.toHaveProperty("exitCode", 2);
    expect(lines.slice(1)).toEqual([
      `${WARN}serve-only install`,
      "✗ built            locally: compile failed (exit 2)",
      "  kv: unknown binding",
    ]);
  });
});

describe("--build forces a side", () => {
  test("--build local builds here on a box that could compile, with no warning", async () => {
    const { box, lines, events, deploy } = setup();
    await deploy({ build: "local" });
    expect(events).toEqual(["stage", "build 2026.12.20", "dispose"]);
    expect(lines[1]).toBe("✓ built            locally · 0.0 s");
    expect(box.calls).not.toContain("stage");
  });

  test("--kit builds here with that kit", async () => {
    const { events, deploy } = setup();
    await deploy({ kit: "2026.12.10" });
    expect(events).toEqual(["stage", "build 2026.12.10", "dispose"]);
  });

  test("--build box on a serve-only box stops before anything is staged, locked or built", async () => {
    const { box, events, deploy } = setup({ info: { compiler: false } });
    await expect(deploy({ build: "box" })).rejects.toThrow(HostError);
    await expect(deploy({ build: "box" })).rejects.toThrow("serve-only install");
    expect(events).toEqual([]);
    expect(box.calls).toEqual(["probe", "probe"]);
  });

  test("--build box does not fall back when the compile is killed", async () => {
    const { box, lines, events, deploy } = setup();
    box.nextCompile = refused(143);
    const failure = deploy({ build: "box" });
    await expect(failure).rejects.toBeInstanceOf(Reported);
    expect(lines.at(-2)).toBe("✗ built            on box: the compile was killed (exit 143), probably out of memory");
    expect(events.some((event) => event.startsWith("build "))).toBe(false);
  });

  test("a local build with no version to take the kit from needs --kit", async () => {
    const { deploy } = setup({ info: { compiler: false, version: undefined } });
    await expect(deploy()).rejects.toThrow("pass --kit <dir | version>");
  });
});
