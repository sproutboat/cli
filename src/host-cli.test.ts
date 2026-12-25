import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { assetsPathForHost, hasHostFlag, hostOnlyFlag, parseHostArgs } from "./host-cli";
import { FAKE_SSH, PROBE_OUTPUT } from "./host-fake";
import { CLI_VERSION } from "./report";

const none = {};

describe("the flags of deploy --host and rollback --host", () => {
  test("a deploy: the host, the project, and the options it takes", () => {
    expect(
      parseHostArgs("deploy", ["--host", "me@box", "./app", "--force", "--kit=/kits/x", "--no-wait"], none),
    ).toEqual({
      command: "deploy",
      host: "me@box",
      directory: "./app",
      force: true,
      kit: "/kits/x",
      probePath: "/",
      to: undefined,
      list: false,
      noWait: true,
      dryRun: false,
      verbosity: "normal",
    });
  });

  test("--verbose and -q: more detail, less output, never both; there is no -v here", () => {
    const deploy = (...flags: string[]) => parseHostArgs("deploy", ["--host", "me@box", ...flags], none);
    expect(deploy()).toMatchObject({ verbosity: "normal" });
    expect(deploy("--verbose")).toMatchObject({ verbosity: "verbose" });
    expect(deploy("-q")).toMatchObject({ verbosity: "quiet" });
    expect(deploy("--quiet")).toMatchObject({ verbosity: "quiet" });
    expect(parseHostArgs("rollback", ["--host", "me@box", "-q"], none)).toMatchObject({ verbosity: "quiet" });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--verbose", "-q"], none)).toEqual({
      error: expect.stringContaining("--verbose and -q cannot be used together"),
    });
    expect(deploy("-v")).toEqual({ error: "unknown option -v" });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--quiet", "--verbose"], none)).toEqual({
      error: expect.stringContaining("cannot be used together"),
    });
  });

  test("a rollback: --to, --list and the probe path", () => {
    expect(
      parseHostArgs("rollback", ["--host=me@box", "--to", "20261213T100000Z", "--probe-path", "/health"], none),
    ).toMatchObject({
      command: "rollback",
      to: "20261213T100000Z",
      probePath: "/health",
      list: false,
    });
    expect(parseHostArgs("rollback", ["--host", "me@box", "--list"], none)).toMatchObject({ list: true });
  });

  test("it does not combine with a control plane, a profile, a team or an environment", () => {
    for (const [globals, flag] of [
      [{ apiUrl: "https://x.test" }, "--api-url"],
      [{ profile: "work" }, "--profile"],
      [{ env: "staging" }, "--env"],
    ] as const)
      expect(parseHostArgs("deploy", ["--host", "me@box"], globals)).toEqual({
        error: expect.stringContaining(`cannot be combined with ${flag}`),
      });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--account", "team"], none)).toEqual({
      error: expect.stringContaining("cannot be combined with --account"),
    });
    const all = parseHostArgs("deploy", ["--host", "me@box", "--account", "t"], {
      apiUrl: "u",
      profile: "p",
      env: "e",
    });
    expect(all).toEqual({
      error: expect.stringContaining("--api-url, --profile, --account, --env"),
    });
  });

  test("the Cloud and operator flags are refused with the reason, secrets included", () => {
    for (const flag of ["--module", "--sproutd", "--generation", "--prepare-out", "--allow-legacy-env"])
      expect(parseHostArgs("deploy", ["--host", "me@box", flag], none)).toEqual({
        error: expect.stringContaining(`${flag} cannot be used with --host`),
      });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--secrets-file", "x.env"], none)).toEqual({
      error: expect.stringContaining("secrets.env on the box, outside the releases, and a deploy never copies them"),
    });
  });

  test("a host that is an option, a missing value and a second project are errors", () => {
    expect(parseHostArgs("deploy", ["--host", "-oProxyCommand=x"], none)).toEqual({
      error: expect.stringContaining("not a host"),
    });
    expect(parseHostArgs("deploy", ["--host"], none)).toEqual({
      error: "--host needs a value",
    });
    expect(parseHostArgs("deploy", ["--host", "me@box", "a", "b"], none)).toEqual({
      error: expect.stringContaining("one project"),
    });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--to", "x"], none)).toEqual({
      error: expect.stringContaining("belong to rollback"),
    });
    expect(parseHostArgs("rollback", ["--host", "me@box", "--kit", "x"], none)).toEqual({
      error: expect.stringContaining("belong to deploy"),
    });
  });

  test("--build takes box or local, is for deploy, and box does not go with --kit", () => {
    expect(parseHostArgs("deploy", ["--host", "me@box"], none)).toMatchObject({
      build: undefined,
    });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--build", "box"], none)).toMatchObject({ build: "box" });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--build=local", "--kit", "2026.12.14"], none)).toMatchObject({
      build: "local",
      kit: "2026.12.14",
    });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--build", "cloud"], none)).toEqual({
      error: '--build takes box or local, not "cloud"',
    });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--build"], none)).toEqual({ error: "--build needs a value" });
    expect(parseHostArgs("deploy", ["--host", "me@box", "--build", "box", "--kit", "x"], none)).toEqual({
      error: expect.stringContaining("cannot be combined with --kit"),
    });
    expect(parseHostArgs("rollback", ["--host", "me@box", "--build", "box"], none)).toEqual({
      error: expect.stringContaining("a rollback relinks a release that is built already"),
    });
    expect(hostOnlyFlag("deploy", ["--build", "box"])).toBe("--build");
  });

  test("which flags only mean something with --host", () => {
    expect(hasHostFlag(["a", "--host", "x"])).toBe(true);
    expect(hasHostFlag(["--host=x"])).toBe(true);
    expect(hasHostFlag(["--dry-run"])).toBe(false);
    expect(hostOnlyFlag("deploy", ["--kit", "x"])).toBe("--kit");
    expect(hostOnlyFlag("deploy", ["--dry-run"])).toBeUndefined();
    expect(hostOnlyFlag("rollback", ["--list"])).toBe("--list");
    expect(hostOnlyFlag("deploy", ["-q"])).toBeUndefined();
    expect(hostOnlyFlag("deploy", ["--verbose"])).toBeUndefined();
    expect(hostOnlyFlag("rollback", ["--verbose"])).toBe("--verbose");
  });

  test("assets must sit inside the project, since the release carries them at the same path", () => {
    expect(assetsPathForHost(undefined)).toBeUndefined();
    expect(assetsPathForHost("./public/")).toBe("public");
    expect(assetsPathForHost("static/site")).toBe("static/site");
    expect(() => assetsPathForHost("../shared")).toThrow("outside the project folder");
    expect(() => assetsPathForHost("/srv/assets")).toThrow("outside the project folder");
  });

  test("assets cannot be the project root or sit in .sproutboat/, the folder of a release that keeps its bundle", () => {
    expect(() => assetsPathForHost(".")).toThrow("outside the project folder");
    expect(() => assetsPathForHost("./")).toThrow("outside the project folder");
    expect(() => assetsPathForHost(".sproutboat")).toThrow("is in .sproutboat/");
    expect(() => assetsPathForHost("./.sproutboat/bundle/")).toThrow("is in .sproutboat/");
    expect(assetsPathForHost(".output/public")).toBe(".output/public");
    expect(assetsPathForHost("public/.sproutboat")).toBe("public/.sproutboat");
  });
});

const MAIN = join(import.meta.dir, "main.ts");
let root: string;
let project: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sb-host-cli-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "ssh"), FAKE_SSH);
  chmodSync(join(root, "bin", "ssh"), 0o755);
  project = join(root, "app");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(
    join(project, "wrangler.jsonc"),
    JSON.stringify({
      name: "shop",
      main: "src/index.js",
      compatibility_date: "2026-11-22",
      secrets: { required: ["API_KEY"] },
    }),
  );
  writeFileSync(join(project, "src", "index.js"), "export default { fetch() { return new Response('ok'); } };\n");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const answers = (entries: unknown[]) => {
  writeFileSync(join(root, "table.json"), JSON.stringify(entries));
  writeFileSync(join(root, "ssh.log"), "");
};
const sshCalls = () =>
  (existsSync(join(root, "ssh.log")) ? readFileSync(join(root, "ssh.log"), "utf8") : "")
    .split("\n")
    .filter((line) => line.startsWith("["))
    .map((line) => String(JSON.parse(line).at(-1)));

async function cli(args: string[], env: Record<string, string | undefined> = {}) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: project,
    env: {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      NO_COLOR: "1",
      SPROUTBOAT_NO_UPDATE_CHECK: "1",
      SPROUTBOAT_SPROUTD: "",
      SPROUTBOAT_GENERATION: "",
      SPROUTBOAT_SPROUTD_KIT: "",
      SPROUTBOAT_TOOLCHAIN_CACHE: join(root, "cache"),
      SPROUTD_ZIG: "",
      HOME: join(root, "home"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

describe("the commands, as a user runs them", () => {
  test("dev has no --host: Wrangler's dev --host means something else", async () => {
    const run = await cli(["dev", "--host", "me@box"]);
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("--host");
    expect(sshCalls()).toEqual([]);
  });

  test("--host with a control plane flag is a usage error before any ssh", async () => {
    answers([]);
    const run = await cli(["deploy", "--host", "me@box", "--api-url", "https://dash.example.com"]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("cannot be combined with --api-url");
    expect(sshCalls()).toEqual([]);
  });

  test("host-only flags without --host say so instead of being ignored", async () => {
    for (const args of [
      ["deploy", "--kit", "x"],
      ["deploy", "--force"],
      ["rollback", "--list"],
      ["rollback", "--to", "x"],
      ["rollback", "--quiet"],
    ]) {
      const run = await cli(args);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain("belongs to --host");
    }
  });

  test("--verbose and -q together are a usage error before any ssh", async () => {
    answers([]);
    const both = await cli(["deploy", "--host", "me@box", "--verbose", "-q"]);
    expect(both.code).toBe(2);
    expect(both.stderr).toContain("--verbose and -q cannot be used together");
    expect(sshCalls()).toEqual([]);
  });

  test("-v is the version on deploy --host and rollback --host, as everywhere, and reaches no box", async () => {
    answers([]);
    for (const args of [
      ["deploy", "--host", "me@box", "-v"],
      ["deploy", "-v", "--host=me@box"],
      ["rollback", "--host", "me@box", "-v", "-q"],
      ["deploy", "-v"],
    ]) {
      const run = await cli(args);
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/^\d+\.\d+\.\d+(-rc\.\d+)?\n$/);
    }
    expect(sshCalls()).toEqual([]);
  });

  test("--verbose is accepted on deploy --host, and is not the version", async () => {
    answers([{ match: "sproutd.service", stdout: "uname=Linux armv7l\n" }]);
    const run = await cli(["deploy", "--host", "me@box", "--verbose"]);
    expect(run.stdout).not.toMatch(/^\d+\.\d+\.\d+(-rc\.\d+)?\n$/);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("sproutd runs on Linux x86-64 and arm64 only");
  }, 30_000);

  test("-q still prints a refusal: the error is never quiet", async () => {
    answers([{ match: "sproutd.service", stdout: "uname=Linux armv7l\n" }]);
    const run = await cli(["deploy", "--host", "me@box", "-q"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("sproutd runs on Linux x86-64 and arm64 only, and me@box is Linux armv7l");
  }, 30_000);

  test("a 32-bit ARM box is refused before anything is built, locked or copied", async () => {
    answers([{ match: "sproutd.service", stdout: "uname=Linux armv7l\n" }]);
    const run = await cli(["deploy", "--host", "me@box"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("sproutd runs on Linux x86-64 and arm64 only, and me@box is Linux armv7l");
    expect(run.stdout).not.toContain("Compiling");
    const calls = sshCalls();
    expect(calls).toHaveLength(2);
    expect(calls.at(-1)).toContain("sproutd.service");
    expect(calls.join("\n")).not.toContain("flock -n 9");
    expect(calls.join("\n")).not.toContain("tar -xf");
  }, 30_000);

  test("an app owned by Alchemy stops with the stack and stage, with no lock taken and nothing built", async () => {
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT },
      {
        match: 'echo "exists=1"',
        stdout: "exists=1\nowner=alchemy:shop/prod/api\nreleases=\nother=0\nsecrets=API_KEY,\n",
      },
    ]);
    const run = await cli(["deploy", "--host", "me@box"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(
      "shop on me@box was deployed by Alchemy (shop/prod); use that, or --force to take it over",
    );
    expect(run.stdout).not.toContain("Compiling");
    expect(sshCalls().join("\n")).not.toContain("flock -n 9");
  }, 30_000);

  test("the box that is not set up says how to set it up", async () => {
    answers([
      {
        match: "sproutd.service",
        stdout: "uname=Linux x86_64\nhas_curl=1\nhas_flock=1\nhas_tar=1\nhas_sha256sum=1\ninstalled=0\n",
      },
    ]);
    const run = await cli(["deploy", "--host", "me@box"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(
      "curl -fsSL https://sproutboat.com/sproutd/install.sh | sh\n  sproutd service install",
    );
  }, 30_000);

  test("--build reaches the command (a box that is not set up still says how to set it up)", async () => {
    answers([
      {
        match: "sproutd.service",
        stdout: "uname=Linux x86_64\nhas_curl=1\nhas_flock=1\nhas_tar=1\nhas_sha256sum=1\ninstalled=0\n",
      },
    ]);
    for (const mode of ["local", "box"]) {
      const run = await cli(["deploy", "--host", "me@box", "--build", mode]);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("sproutd service install");
    }
    const rollback = await cli(["rollback", "--host", "me@box", "--build", "box"]);
    expect(rollback.code).toBe(2);
  }, 30_000);

  test("a build the kit refuses is a ✗ built line and the reason, with the kit's exit code, and nothing is copied", async () => {
    const kit = join(root, "refusing-kit");
    mkdirSync(kit, { recursive: true });
    const compile = `console.error(JSON.stringify({ field: "handler", reason: "needs a default export" })); process.exit(2);\n`;
    writeFileSync(join(kit, "compile"), compile);
    // The kit runs on the Bun its generation names: this one, so no Bun is downloaded.
    mkdirSync(join(kit, "generation"), { recursive: true });
    writeFileSync(join(kit, "generation", "manifest.json"), JSON.stringify({ bunVersion: Bun.version }));
    writeFileSync(
      join(kit, "manifest.json"),
      JSON.stringify({
        version: "2026.12.22",
        abi: "0".repeat(64),
        runtime: "bun",
      }),
    );
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT },
      {
        match: 'echo "exists=1"',
        stdout: "exists=0\nreleases=\nother=0\nsecrets=API_KEY,\n",
      },
      { match: "flock -n 9", hold: true, stdout: "HELD\n" },
    ]);
    // Piped, as here, the lines are the terminal's, with the same symbols and no escape code, whether or not NO_COLOR is set.
    const run = await cli(["deploy", "--host", "me@box", "--kit", kit], {
      NO_COLOR: "",
    });
    expect(run.code).toBe(2);
    expect(run.stdout).toContain("shop → me@box (sproutd 2026.12.13.1)");
    expect(run.stderr).toContain("✗ built            locally: handler: needs a default export");
    expect(run.stdout + run.stderr).not.toContain("\x1b");
    expect(run.stdout + run.stderr).not.toMatch(/\b(ok|FAIL|undo)\b/);
    // Nothing in the toolchain cache yet: the first build says it is fetching the toolchain, once, as a status line.
    expect(run.stdout).toContain("… first build      downloading the toolchain\n");
    expect(run.stdout.split("first build")).toHaveLength(2);
    expect(run.stdout).not.toContain("Compiling");
    expect(sshCalls().join("\n")).not.toContain("tar -xf");
    const cached = join(root, "cache", "sproutd-kit", "compile-2026.12.22");
    const zig = join(
      cached,
      `zig-${arch() === "arm64" ? "aarch64" : "x86_64"}-${platform() === "darwin" ? "macos" : "linux"}-0.16.0`,
    );
    mkdirSync(zig, { recursive: true });
    writeFileSync(join(zig, ".complete"), "");
    const warm = await cli(["deploy", "--host", "me@box", "--kit", kit]);
    expect(warm.stdout).not.toContain("first build");
    rmSync(cached, { recursive: true, force: true });
    const own = await cli(["deploy", "--host", "me@box", "--kit", kit], {
      SPROUTD_ZIG: "/opt/zig/zig",
    });
    expect(own.stdout).not.toContain("first build");
    const hushed = await cli(["deploy", "--host", "me@box", "--kit", kit, "-q"]);
    expect(hushed.stdout).not.toContain("first build");
    const loud = await cli(["deploy", "--host", "me@box", "--kit", kit, "--verbose"]);
    expect(loud.code).toBe(2);
    expect(loud.stdout).toContain("sproutd (kit 2026.12.22)");
    expect(loud.stdout).toContain("… first build      downloading the toolchain");
    expect(loud.stdout).toContain("the first compile downloads about 455 MB of Zig");
  }, 30_000);

  test("a local build compiles the staged project and uploads its bundle, with the record in build.json", async () => {
    const kit = join(root, "writing-kit");
    mkdirSync(join(kit, "generation"), { recursive: true });
    // Writes what the kit writes, and keeps the wrangler file it was given, to show which project it compiled.
    const compile = [
      'const fs = require("fs"); const path = require("path");',
      "const at = (name) => process.argv[process.argv.indexOf(name) + 1];",
      'const wrangler = at("--wrangler"); const out = at("--out");',
      "fs.mkdirSync(out, { recursive: true });",
      'fs.writeFileSync(path.join(out, "module.so"), "module");',
      'fs.writeFileSync(path.join(out, "wrangler.jsonc"), fs.readFileSync(wrangler));',
      'fs.writeFileSync(path.join(out, "build.json"), JSON.stringify({ schema: 1, name: "shop", bindings: { kv: [], d1: [], r2: [], queues: [], durableObjects: [], services: [], secrets: ["API_KEY"], crons: [] }, vars: { env: [], baked: {} } }));',
      `fs.writeFileSync(${JSON.stringify(join(root, "kit-saw.json"))}, JSON.stringify({ wrangler, text: fs.readFileSync(wrangler, "utf8"), files: fs.readdirSync(path.dirname(wrangler)) }));`,
    ].join("\n");
    writeFileSync(join(kit, "compile"), compile);
    writeFileSync(join(kit, "generation", "manifest.json"), JSON.stringify({ bunVersion: Bun.version }));
    writeFileSync(join(kit, "manifest.json"), JSON.stringify({ version: "2026.12.22", abi: "ab".repeat(32) }));
    const saved = join(root, "upload.tar");
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT },
      { match: 'echo "exists=1"', stdout: "exists=0\nreleases=\nother=0\nsecrets=API_KEY,\n" },
      { match: "flock -n 9", hold: true, stdout: "HELD\n" },
      { match: "tar -xf -", saveStdin: saved, code: 65, stderr: "stop here\n" },
    ]);
    const run = await cli(["deploy", "--host", "me@box", "--kit", kit, "--build", "local"], {
      SPROUTD_ZIG: "/opt/zig/zig",
    });
    expect(run.stderr).toContain("stop here");
    const saw = JSON.parse(readFileSync(join(root, "kit-saw.json"), "utf8"));
    expect(saw.wrangler.startsWith(project)).toBe(false);
    expect(JSON.parse(saw.text).main).toBe("worker.js");
    expect(saw.files.sort()).toEqual([".sproutboat", "worker.js", "wrangler.jsonc"]);
    const names = Bun.spawnSync(["tar", "-tf", saved]).stdout.toString().split("\n").filter(Boolean);
    expect(names).toEqual(
      expect.arrayContaining([
        "module.so",
        "build.json",
        ".sproutboat/bundle/worker.js",
        ".sproutboat/bundle/wrangler.jsonc",
      ]),
    );
    const out = join(root, "unpacked");
    mkdirSync(out, { recursive: true });
    Bun.spawnSync(["tar", "-xf", saved, "-C", out]);
    const kept = readFileSync(join(out, ".sproutboat", "bundle", "worker.js"));
    const sha = new Bun.CryptoHasher("sha256").update(kept).digest("hex");
    expect(JSON.parse(readFileSync(join(out, ".sproutboat", "bundle", "wrangler.jsonc"), "utf8")).main).toBe(
      "worker.js",
    );
    const deploy = JSON.parse(readFileSync(join(out, "build.json"), "utf8")).deploy;
    expect(deploy).toMatchObject({
      sproutd: "2026.12.22",
      abi: "ab".repeat(32),
      bundle: { format: 1, dir: ".sproutboat/bundle", main: "worker.js", wrangler: "wrangler.jsonc", sha256: sha },
    });
    expect(deploy.cli).toBe(CLI_VERSION);
    const upload = sshCalls().find((call) => call.includes("tar -xf -"))!;
    expect(upload).toContain(`'${sha}'`);
  }, 30_000);

  test("an arm64 box builds locally for arm64: an x86-64 kit directory is refused and nothing is copied", async () => {
    const kit = join(root, "x64-kit-for-arm");
    mkdirSync(kit, { recursive: true });
    writeFileSync(join(kit, "compile"), "process.exit(0);\n");
    writeFileSync(
      join(kit, "manifest.json"),
      JSON.stringify({ version: "2026.12.23", abi: "0".repeat(64), runtime: "bun" }),
    );
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT.replace("uname=Linux x86_64", "uname=Linux aarch64") },
      { match: 'echo "exists=1"', stdout: "exists=0\nreleases=\nother=0\nsecrets=API_KEY,\n" },
      { match: "flock -n 9", hold: true, stdout: "HELD\n" },
    ]);
    const run = await cli(["deploy", "--host", "me@box", "--kit", kit, "--verbose"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toContain("box       me@box: sproutd 2026.12.13.1, Linux aarch64");
    expect(run.stderr).toContain("✗ built            locally: no compile kit");
    expect(run.stdout + run.stderr).toContain(
      "is a compile kit for Linux x86-64 (no target: x86-64), and this build is for Linux arm64",
    );
    expect(sshCalls().join("\n")).not.toContain("tar -xf");
  }, 30_000);

  test("rollback --host on an app another tool owns changes nothing", async () => {
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT },
      {
        match: 'echo "exists=1"',
        stdout:
          "exists=1\nowner=alchemy:shop/prod/api\ncurrent=releases/20261213T110000Z\nreleases=20261213T100000Z,20261213T110000Z,\nother=0\n",
      },
    ]);
    const run = await cli(["rollback", "--host", "me@box"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("deployed by Alchemy (shop/prod)");
    expect(sshCalls().join("\n")).not.toContain("mv -T");
  }, 30_000);
});
