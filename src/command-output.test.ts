import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCommandOutput,
  formatCommandEvent,
  formatCompiledValue,
  formatElapsedStep,
  parseOutputFlags,
  startLongStep,
} from "./command-output";
import { colorWanted } from "./style";

const plain = { color: false };
const style = (verbosity: "quiet" | "normal" | "verbose", color = false) => ({ verbosity, color });

describe("local command events", () => {
  test("status lines, info blocks, detail, notes and warnings", () => {
    expect(
      formatCommandEvent({ kind: "step", mark: "ok", step: "compiled", value: "<0.1 s · cache hit" }, plain),
    ).toEqual({ stream: "out", text: "✓ compiled         <0.1 s · cache hit" });
    expect(formatCommandEvent({ kind: "step", mark: "ok", step: "built", value: "hello-app" }, plain)).toEqual({
      stream: "out",
      text: "✓ built            hello-app",
    });
    expect(formatCommandEvent({ kind: "step", mark: "ok", step: "checked", value: "hello-app" }, plain).text).toBe(
      "✓ checked          hello-app",
    );
    expect(formatCommandEvent({ kind: "info", label: "entry", value: "src/index.js" }, plain)).toEqual({
      stream: "out",
      text: "entry     src/index.js",
    });
    expect(
      formatCommandEvent({ kind: "info", label: "compat", value: "2026-11-01 is Cloudflare's date" }, plain),
    ).toEqual({ stream: "out", text: "compat    2026-11-01 is Cloudflare's date" });
    expect(formatCommandEvent({ kind: "detail", line: "  | compiled" }, plain)).toEqual({
      stream: "out",
      text: "  | compiled",
    });
    expect(formatCommandEvent({ kind: "note", line: "  watching for changes" }, plain)).toEqual({
      stream: "out",
      text: "  watching for changes",
    });
    expect(formatCommandEvent({ kind: "warn", message: "! careful" }, plain)).toEqual({
      stream: "err",
      text: "! careful",
    });
    expect(
      formatCommandEvent({ kind: "step", mark: "warn", step: "host build", value: "local only" }, plain).stream,
    ).toBe("err");
  });

  test("colour paints only the mark and dims the value; without colour there is no escape code", () => {
    const ok = formatCommandEvent(
      { kind: "step", mark: "ok", step: "built", value: "hello-app" },
      { color: true },
    ).text;
    expect(ok).toBe("\x1b[92m✓\x1b[0m built            \x1b[2mhello-app\x1b[0m");
    expect(ok).not.toContain("\x1b[31m");
    const info = formatCommandEvent({ kind: "info", label: "entry", value: "src/index.js" }, { color: true }).text;
    expect(info).toBe("entry     \x1b[2msrc/index.js\x1b[0m");
    const warn = formatCommandEvent({ kind: "warn", message: "careful" }, { color: true }).text;
    expect(warn).toBe("\x1b[33m!\x1b[0m careful");
    expect(formatCommandEvent({ kind: "note", line: "  hint" }, { color: true }).text).toBe("\x1b[2m  hint\x1b[0m");
  });

  test("units: seconds with one decimal, <0.1 s under a tenth, and the cache state", () => {
    expect(formatCompiledValue(40, "hit")).toBe("<0.1 s · cache hit");
    expect(formatCompiledValue(8, "hit")).toBe("<0.1 s · cache hit");
    expect(formatCompiledValue(101_607, "miss")).toBe("101.6 s · cache miss");
  });

  test("the long-step line shows elapsed seconds every interval", () => {
    expect(formatElapsedStep("compiling", 10_000, plain)).toBe("… compiling        10 s");
    expect(formatElapsedStep("compiling", 20_000, plain)).toBe("… compiling        20 s");
  });
});

describe("what each verbosity lets through", () => {
  const run = (verbosity: "quiet" | "normal" | "verbose") => {
    const out: string[] = [];
    const err: string[] = [];
    const io = createCommandOutput(style(verbosity), { out: (l) => out.push(l), err: (l) => err.push(l) });
    io.info("target", "linux-x86_64 (Porffor + Zig, static)");
    io.step("ok", "compiled", "<0.1 s · cache hit");
    io.info("output", "/tmp/app/.sproutboat/dist/abc");
    io.detail("run it: dist/hello-app");
    io.note("  watching for changes, ctrl-c to stop");
    io.warn("careful");
    io.step("warn", "host build", "runs here, not deployable");
    io.step("ok", "built", "hello-app", { final: true });
    return { out, err };
  };

  test("the default prints the status lines and notes, hides target, output and detail", () => {
    expect(run("normal")).toEqual({
      out: [
        "✓ compiled         <0.1 s · cache hit",
        "  watching for changes, ctrl-c to stop",
        "✓ built            hello-app",
      ],
      err: ["! careful", "! host build       runs here, not deployable"],
    });
  });

  test("--verbose adds target, output and detail lines", () => {
    expect(run("verbose").out).toEqual([
      "target    linux-x86_64 (Porffor + Zig, static)",
      "✓ compiled         <0.1 s · cache hit",
      "output    /tmp/app/.sproutboat/dist/abc",
      "run it: dist/hello-app",
      "  watching for changes, ctrl-c to stop",
      "✓ built            hello-app",
    ]);
  });

  test("-q keeps errors and the final line only", () => {
    expect(run("quiet")).toEqual({ out: ["✓ built            hello-app"], err: [] });
  });

  test("the colour rule: a terminal and no NO_COLOR; a pipe never has colour", () => {
    expect(colorWanted(true, {})).toBe(true);
    expect(colorWanted(true, { NO_COLOR: "1" })).toBe(false);
    expect(colorWanted(false, {})).toBe(false);
  });

  test("the shared output flags parse and strip, and -q with --verbose conflicts", () => {
    expect(parseOutputFlags(["app", "-q"])).toEqual({ verbosity: "quiet", args: ["app"], conflict: false });
    expect(parseOutputFlags(["app", "--quiet", "--verbose"])).toEqual({
      verbosity: "normal",
      args: ["app"],
      conflict: true,
    });
    expect(parseOutputFlags(["--verbose", "check", "--allow-legacy-env"])).toEqual({
      verbosity: "verbose",
      args: ["check", "--allow-legacy-env"],
      conflict: false,
    });
    expect(parseOutputFlags([])).toEqual({ verbosity: "normal", args: [], conflict: false });
  });
});

describe("the long compile progress line", () => {
  test("piped: a new line per 10 s, and stop prints nothing more", async () => {
    let time = 0;
    const writes: string[] = [];
    const progress = startLongStep({
      step: "compiling",
      color: false,
      inPlace: false,
      write: (text) => writes.push(text),
      intervalMs: 5,
      now: () => time,
    });
    time = 10_000;
    await Bun.sleep(15);
    time = 20_000;
    await Bun.sleep(15);
    progress.stop();
    expect(writes.length).toBeGreaterThanOrEqual(2);
    expect(writes[0]).toBe("… compiling        10 s\n");
    expect(writes).toContain("… compiling        20 s\n");
    for (const line of writes) expect(line).toMatch(/^… compiling +(?:10|20) s\n$/);
  });

  test("on a terminal: the same line is updated in place and cleared when the step ends", async () => {
    let time = 0;
    const writes: string[] = [];
    const progress = startLongStep({
      step: "compiling",
      color: false,
      inPlace: true,
      write: (text) => writes.push(text),
      intervalMs: 5,
      now: () => time,
    });
    time = 10_000;
    await Bun.sleep(12);
    progress.stop();
    expect(writes.length).toBeGreaterThanOrEqual(2);
    expect(writes[0]).toBe("\r\x1b[2K… compiling        10 s");
    expect(writes.at(-1)).toBe("\r\x1b[2K");
    for (const line of writes.slice(0, -1)) {
      expect(line.startsWith("\r\x1b[2K… compiling")).toBe(true);
      expect(line.endsWith("10 s")).toBe(true);
    }
  });
});

describe("no emoji, em dash or en dash in any local command line", () => {
  test("the lines", () => {
    const lines = [
      "✓ compiled         101.6 s · cache miss",
      "✓ built            hello-app",
      "entry     src/index.js · native-fetch",
      "compat    2026-11-01 is Cloudflare's date: the build uses 2026-11-22",
      "✓ wrote            worker-configuration.d.ts",
      "✓ created          demo/wrangler.jsonc",
      "✓ checked          hello-app",
      "✓ running          hello-app on http://127.0.0.1:8787",
      "… compiling        10 s",
    ].join("\n");
    expect(lines).not.toMatch(/\p{Extended_Pictographic}|\u2014|\u2013/u);
  });
});

const MAIN = join(import.meta.dir, "main.ts");
const CODE = `export default { fetch() { return new Response("hi"); } };\n`;
const CONFIG = '{ "name": "hello-app", "main": "src/index.js", "compatibility_date": "2026-11-01" }\n';
const roots: string[] = [];
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function scratch(): Promise<{ root: string; configDir: string; project: string }> {
  const root = await mkdtemp(join(tmpdir(), "sb-command-output-"));
  roots.push(root);
  const configDir = join(root, "config");
  const project = join(root, "app");
  await mkdir(join(configDir, "sproutboat"), { recursive: true });
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "wrangler.jsonc"), CONFIG);
  await writeFile(join(project, "src", "index.js"), CODE);
  return { root, configDir, project };
}

function cliEnv(configDir: string, extra: Record<string, string> = {}) {
  const env = { ...process.env };
  for (const name of [
    "SPROUTBOAT_API_URL",
    "SPROUTBOAT_API_TOKEN",
    "SPROUTBOAT_TOKEN",
    "SPROUTBOAT_PROFILE",
    "SPROUTBOAT_ACCOUNT",
  ])
    delete env[name];
  return {
    ...env,
    SPROUTBOAT_CONFIG_DIR: configDir,
    SPROUTBOAT_NO_UPDATE_CHECK: "1",
    npm_config_user_agent: "",
    CI: "",
    NO_COLOR: "1",
    ...extra,
  };
}

async function piped(
  configDir: string,
  cwd: string,
  args: string[],
  extra: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd,
    env: cliEnv(configDir, extra),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

async function onTerminal(
  configDir: string,
  cwd: string,
  args: string[],
  extra: Record<string, string> = {},
): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd,
    env: cliEnv(configDir, extra),
    terminal: {
      cols: 140,
      rows: 40,
      data: (_terminal, data) => void chunks.push(new TextDecoder().decode(data)),
    },
  });
  const code = await child.exited;
  return { code, out: chunks.join("").replaceAll("\r\n", "\n") };
}

/** Seed the project's compile cache with a called-for binary, so `build` answers a cache hit without compiling. */
async function seedBuildCache(project: string): Promise<void> {
  const src = join(import.meta.dir);
  const script = `
    import { readFile } from "node:fs/promises";
    import { join } from "node:path";
    import { buildCacheKey } from ${JSON.stringify(join(src, "build.ts"))};
    import { bundleHandler } from ${JSON.stringify(join(src, "bundle.ts"))};
    import { loadProjectText } from ${JSON.stringify(join(src, "project-config.ts"))};
    const project = process.cwd();
    const loaded = loadProjectText("wrangler.jsonc", await readFile(join(project, "wrangler.jsonc"), "utf8"), { directory: project });
    if (!loaded.ok) throw new Error(loaded.errors.join("; "));
    const sourcePath = join(project, "src", "index.js");
    const { code } = await bundleHandler(sourcePath, project, { compatibilityDate: loaded.value.compatibility_date });
    process.stdout.write(await buildCacheKey({ projectDir: project, config: loaded.value, sourcePath, source: code, target: "linux-x86_64" }));
  `;
  const keyOf = Bun.spawn([process.execPath, "-e", script], {
    cwd: project,
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [key, keyErr, keyCode] = await Promise.all([
    new Response(keyOf.stdout).text(),
    new Response(keyOf.stderr).text(),
    keyOf.exited,
  ]);
  if (keyCode !== 0) throw new Error(`cache key: ${keyErr}`);
  const entry = join(project, ".sproutboat", "compile-cache", key);
  await mkdir(entry, { recursive: true });
  const bytes = Buffer.from("#!/bin/sh\nexit 0\n");
  await writeFile(join(entry, "sprout"), bytes, { mode: 0o755 });
  const hash = createHash("sha256").update(bytes).digest("hex");
  await writeFile(join(entry, "cache.json"), JSON.stringify({ key, hash, size: bytes.byteLength }));
}

const expectNoEmojiOrDash = (text: string) => expect(text).not.toMatch(/\p{Extended_Pictographic}|\u2014|\u2013/u);
const TIME = "(?:<0\\.1 s|\\d+\\.\\d s)";

describe("check output", () => {
  test("piped: the ✓ line and the dim info block with entry and compat", async () => {
    const { configDir, project } = await scratch();
    const run = await piped(configDir, project, ["check"]);
    expect(run).toEqual({
      code: 0,
      stdout: [
        "✓ checked          hello-app",
        "entry     src/index.js · native-fetch",
        "compat    2026-11-01 is Cloudflare's date: the build uses 2026-11-22, so handlers get (request, env, ctx) as on Workers",
        "",
      ].join("\n"),
      stderr: "",
    });
    expectNoEmojiOrDash(run.stdout);
  });

  test("NO_COLOR on a terminal prints the same text; colour paints only marks and values", async () => {
    const { configDir, project } = await scratch();
    const quiet = await onTerminal(configDir, project, ["check"], { NO_COLOR: "1" });
    expect(quiet.code).toBe(0);
    expect(quiet.out).not.toContain("\x1b");
    expect(quiet.out).toContain("✓ checked          hello-app");
    expect(quiet.out).toContain("entry     src/index.js · native-fetch");

    const colored = await onTerminal(configDir, project, ["check"], { NO_COLOR: "" });
    expect(colored.code).toBe(0);
    expect(colored.out).toContain("\x1b[92m✓\x1b[0m checked          \x1b[2mhello-app\x1b[0m");
    expect(colored.out).toContain("entry     \x1b[2msrc/index.js · native-fetch\x1b[0m");
    expect(colored.out).not.toContain("\x1b[31m");
  });

  test("-q keeps only the final checked line, and --verbose adds the config path", async () => {
    const { configDir, project } = await scratch();
    const hushed = await piped(configDir, project, ["check", "-q"]);
    expect(hushed).toEqual({ code: 0, stdout: "✓ checked          hello-app\n", stderr: "" });
    const loud = await piped(configDir, project, ["check", "--verbose"]);
    expect(loud.code, loud.stderr).toBe(0);
    expect(loud.stderr).toBe("");
    const real = await realpath(project);
    expect(loud.stdout).toBe(
      [
        "✓ checked          hello-app",
        "entry     src/index.js · native-fetch",
        "compat    2026-11-01 is Cloudflare's date: the build uses 2026-11-22, so handlers get (request, env, ctx) as on Workers",
        `project   ${real}/wrangler.jsonc`,
        "",
      ].join("\n"),
    );
    const conflict = await piped(configDir, project, ["check", "--verbose", "-q"]);
    expect(conflict.code).toBe(2);
    expect(conflict.stderr).toContain("check: --verbose and -q cannot be used together");
  });
});

describe("build output", () => {
  test("piped: ✓ compiled with the cache state, then ✓ built", async () => {
    const { configDir, project } = await scratch();
    await seedBuildCache(project);
    const run = await piped(configDir, project, ["build"]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).toMatch(
      new RegExp(`^✓ compiled         ${TIME} · cache hit\\n✓ built            hello-app\\n$`),
    );
    expect(run.stdout.trimEnd().split("\n")).toHaveLength(2);
    expectNoEmojiOrDash(run.stdout);
  });

  test("-q keeps only the final built line", async () => {
    const { configDir, project } = await scratch();
    await seedBuildCache(project);
    const run = await piped(configDir, project, ["build", "-q"]);
    expect(run).toEqual({ code: 0, stdout: "✓ built            hello-app\n", stderr: "" });
  });

  test("--verbose adds the target, the output path and detail", async () => {
    const { configDir, project } = await scratch();
    await seedBuildCache(project);
    const run = await piped(configDir, project, ["build", "--verbose"]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    const real = await realpath(project);
    expect(run.stdout).toMatch(
      new RegExp(
        `^target    linux-x86_64 \\(Porffor \\+ Zig, static\\)\\n✓ compiled         ${TIME} · cache hit\\noutput    ${real.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.sproutboat/dist/[0-9a-f]+\\n✓ built            hello-app\\n$`,
      ),
    );
  });

  test("NO_COLOR on a terminal prints the same text; colour paints only marks and values", async () => {
    const { configDir, project } = await scratch();
    await seedBuildCache(project);
    const quiet = await onTerminal(configDir, project, ["build"], { NO_COLOR: "1" });
    expect(quiet.code).toBe(0);
    expect(quiet.out).not.toContain("\x1b");
    expect(quiet.out).toMatch(new RegExp(`^✓ compiled         ${TIME} · cache hit\\n✓ built            hello-app\\n$`));

    const colored = await onTerminal(configDir, project, ["build"], { NO_COLOR: "" });
    expect(colored.code).toBe(0);
    expect(colored.out).toContain("\x1b[92m✓\x1b[0m compiled         \x1b[2m");
    expect(colored.out).toContain("\x1b[92m✓\x1b[0m built            \x1b[2mhello-app\x1b[0m");
    expect(colored.out).not.toContain("\x1b[31m");
  });

  test("--verbose with -q is a usage error, exit 2", async () => {
    const { configDir, project } = await scratch();
    const run = await piped(configDir, project, ["build", "--verbose", "-q"]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("--verbose and -q cannot be used together");
  });
});

describe("init and types output", () => {
  test("init prints ✓ created lines, a final line and the next hint with no emoji", async () => {
    const { root, configDir } = await scratch();
    const run = await piped(configDir, root, ["init", "demo", "-y", "--no-install", "--no-git"]);
    expect(run).toEqual({
      code: 0,
      stdout: [
        "✓ created          demo/wrangler.jsonc",
        "✓ created          demo/src/index.js",
        "✓ created          demo/.gitignore",
        "✓ created          demo/package.json",
        "✓ created          demo",
        "  next: cd demo && npm install && npm run dev",
        "",
      ].join("\n"),
      stderr: "",
    });
    expectNoEmojiOrDash(run.stdout + run.stderr);
  });

  test("init -q keeps only the final line, --verbose adds the template and path, and the flags conflict", async () => {
    const { root, configDir } = await scratch();
    const hushed = await piped(configDir, root, ["init", "quiet-demo", "-y", "--no-install", "--no-git", "-q"]);
    expect(hushed).toEqual({ code: 0, stdout: "✓ created          quiet-demo\n", stderr: "" });
    const loud = await piped(configDir, root, ["init", "loud-demo", "-y", "--no-install", "--no-git", "--verbose"]);
    expect(loud.code, loud.stderr).toBe(0);
    expect(loud.stderr).toBe("");
    const real = await realpath(join(root, "loud-demo"));
    expect(loud.stdout).toBe(
      [
        "template  hello",
        `project   ${real}`,
        "✓ created          loud-demo/wrangler.jsonc",
        "✓ created          loud-demo/src/index.js",
        "✓ created          loud-demo/.gitignore",
        "✓ created          loud-demo/package.json",
        "✓ created          loud-demo",
        "  next: cd loud-demo && npm install && npm run dev",
        "",
      ].join("\n"),
    );
    const conflict = await piped(configDir, root, ["init", "bad-demo", "-q", "--verbose"]);
    expect(conflict.code).toBe(2);
    expect(conflict.stderr).toContain("init: --verbose and -q cannot be used together");
  });

  test("types writes the file with a ✓ line and --check says it is up to date", async () => {
    const { configDir, project } = await scratch();
    const write = await piped(configDir, project, ["types"]);
    expect(write).toEqual({
      code: 0,
      stdout: [
        "✓ wrote            worker-configuration.d.ts",
        '  Commit it, and add it to the "include" of your tsconfig. Rerun after changing the config.',
        "",
      ].join("\n"),
      stderr: "",
    });
    const check = await piped(configDir, project, ["types", "--check"]);
    expect(check).toEqual({
      code: 0,
      stdout: "✓ types            worker-configuration.d.ts is up to date\n",
      stderr: "",
    });
  });

  test("types -q keeps the final line, --verbose adds the file path, and the flags conflict", async () => {
    const { configDir, project } = await scratch();
    const hushed = await piped(configDir, project, ["types", "-q"]);
    expect(hushed).toEqual({ code: 0, stdout: "✓ wrote            worker-configuration.d.ts\n", stderr: "" });
    const loud = await piped(configDir, project, ["types", "--verbose"]);
    expect(loud.code, loud.stderr).toBe(0);
    const real = await realpath(project);
    expect(loud.stdout).toBe(
      [
        "✓ wrote            worker-configuration.d.ts",
        `file      ${real}/worker-configuration.d.ts`,
        '  Commit it, and add it to the "include" of your tsconfig. Rerun after changing the config.',
        "",
      ].join("\n"),
    );
    const checkQuiet = await piped(configDir, project, ["types", "--check", "-q"]);
    expect(checkQuiet.stdout).toBe("✓ types            worker-configuration.d.ts is up to date\n");
    const conflict = await piped(configDir, project, ["types", "--verbose", "--quiet"]);
    expect(conflict.code).toBe(2);
    expect(conflict.stderr).toContain("types: --verbose and -q cannot be used together");
  });

  test("dev refuses --verbose with -q before building", async () => {
    const { configDir, project } = await scratch();
    const conflict = await piped(configDir, project, ["dev", "--verbose", "-q"]);
    expect(conflict.code).toBe(2);
    expect(conflict.stdout).toBe("");
    expect(conflict.stderr).toContain("dev: --verbose and -q cannot be used together");
  });
});
