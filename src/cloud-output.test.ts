import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import {
  createCloudOutput,
  formatBuildState,
  formatBuildSummary,
  formatCloudEvent,
  formatCloudHead,
  formatKiB,
  formatLogLines,
  formatMB,
  formatSeconds,
  type CloudEvent,
} from "./cloud-output";
import { colorWanted } from "./style";

const plain = { color: false };
const style = (verbosity: "quiet" | "normal" | "verbose", color = false) => ({ verbosity, color });

describe("Cloud deploy events", () => {
  test("the head line and the status lines of the deploy report", () => {
    expect(formatCloudEvent({ kind: "head", app: "hello-app", team: "acme" }, plain)).toEqual({
      stream: "out",
      text: "hello-app → acme",
    });
    const events: CloudEvent[] = [
      { kind: "step", mark: "ok", step: "bundled", value: "src/index.ts · 1 KiB" },
      { kind: "step", mark: "ok", step: "uploaded", value: "index.js eedeb7a8050d · 1 KiB" },
      { kind: "step", mark: "wait", step: "building", value: "queued, position 1" },
      { kind: "step", mark: "ok", step: "built", value: "4.1 s · peak memory 742 MB" },
      { kind: "step", mark: "ok", step: "live", value: "https://hello-app.acme.sproutboat.app · generation 1" },
    ];
    expect(events.map((event) => formatCloudEvent(event, plain).text)).toEqual([
      "✓ bundled          src/index.ts · 1 KiB",
      "✓ uploaded         index.js eedeb7a8050d · 1 KiB",
      "… building         queued, position 1",
      "✓ built            4.1 s · peak memory 742 MB",
      "✓ live             https://hello-app.acme.sproutboat.app · generation 1",
    ]);
    expect(formatCloudHead("hello-app", "acme")).toBe("hello-app → acme");
  });

  test("info is label padded to 10 and dim value; detail is dim; warn is amber mark on stderr", () => {
    expect(
      formatCloudEvent({ kind: "info", label: "route", value: "https://hello.acme.sproutboat.app" }, plain),
    ).toEqual({ stream: "out", text: "route     https://hello.acme.sproutboat.app" });
    expect(
      formatCloudEvent({ kind: "info", label: "route", value: "https://hello.acme.sproutboat.app" }, { color: true })
        .text,
    ).toBe("route     \x1b[2mhttps://hello.acme.sproutboat.app\x1b[0m");
    expect(formatCloudEvent({ kind: "detail", line: "  | compiled" }, { color: true }).text).toBe(
      "\x1b[2m  | compiled\x1b[0m",
    );
    expect(formatCloudEvent({ kind: "warn", message: "! a warning" }, { color: true })).toEqual({
      stream: "err",
      text: "\x1b[33m!\x1b[0m a warning",
    });
    expect(formatCloudEvent({ kind: "step", mark: "fail", step: "built", value: "x" }, plain).stream).toBe("err");
    expect(formatCloudEvent({ kind: "step", mark: "warn", step: "live", value: "x" }, plain).stream).toBe("err");
  });

  test("colour paints only the mark and dims the value; without colour there is no escape code", () => {
    const ok = formatCloudEvent({ kind: "step", mark: "ok", step: "built", value: "4.1 s" }, { color: true }).text;
    expect(ok).toBe("\x1b[92m✓\x1b[0m built            \x1b[2m4.1 s\x1b[0m");
    expect(formatCloudEvent({ kind: "step", mark: "ok", step: "built", value: "4.1 s" }, plain).text).not.toContain(
      "\x1b",
    );
    const wait = formatCloudEvent(
      { kind: "step", mark: "wait", step: "building", value: "queued, position 1" },
      { color: true },
    ).text;
    expect(wait).toContain("\x1b[2mqueued, position 1\x1b[0m");
  });

  test("units: seconds with one decimal and <0.1 s under a tenth, KiB and MB", () => {
    expect(formatSeconds(40)).toBe("<0.1 s");
    expect(formatSeconds(100)).toBe("0.1 s");
    expect(formatSeconds(4_100)).toBe("4.1 s");
    expect(formatKiB(10)).toBe("1 KiB");
    expect(formatKiB(2048)).toBe("2 KiB");
    expect(formatMB(742 * 1048576)).toBe("742 MB");
  });

  test("build summary and state values", () => {
    const view = (
      extra: Partial<{ cached: boolean; stats: { wallMs: number | null; peakMemoryBytes: number | null } }> = {},
    ) => ({
      cached: false,
      stats: { wallMs: 4100, peakMemoryBytes: 742 * 1048576 },
      ...extra,
    });
    expect(formatBuildSummary(view())).toBe("4.1 s · peak memory 742 MB");
    expect(formatBuildSummary(view({ stats: { wallMs: 900, peakMemoryBytes: null } }))).toBe("0.9 s");
    expect(formatBuildSummary(view({ cached: true, stats: { wallMs: null, peakMemoryBytes: null } }))).toBe(
      "cached · identical to an earlier build",
    );
    expect(formatBuildSummary(view({ stats: { wallMs: null, peakMemoryBytes: null } }))).toBeUndefined();
    expect(formatBuildState("queued", 1)).toBe("queued, position 1");
    expect(formatBuildState("queued", null)).toBe("queued");
    expect(formatBuildState("queued", 1, "waiting for memory")).toBe("queued, position 1, waiting for memory");
    expect(formatBuildState("building", null)).toBeUndefined();
    expect(formatLogLines("a\nb\n\n")).toEqual(["  | a", "  | b"]);
  });

  test("no emoji, em dash or en dash in any deploy line", () => {
    const lines = [
      "hello-app → acme",
      "✓ bundled          src/index.ts · 1 KiB",
      "✓ uploaded         index.js eedeb7a8050d · 1 KiB",
      "… building         queued, position 1",
      "✓ built            4.1 s · peak memory 742 MB",
      "✓ live             https://hello-app.acme.sproutboat.app · generation 1",
      "  | porffor: compiled in 1.0 s",
      "route     https://hello-app.acme.sproutboat.app  (workers_dev is on by default: the config declares no routes)",
    ].join("\n");
    expect(lines).not.toMatch(/\p{Extended_Pictographic}|\u2014|\u2013/u);
  });
});

describe("what each verbosity lets through", () => {
  const run = (verbosity: "quiet" | "normal" | "verbose") => {
    const out: string[] = [];
    const err: string[] = [];
    const io = createCloudOutput(style(verbosity), { out: (l) => out.push(l), err: (l) => err.push(l) });
    io.head("hello-app", "acme");
    io.info("route", "https://hello-app.acme.sproutboat.app");
    io.detail("  | compiled");
    io.step("wait", "building", "queued, position 1");
    io.step("ok", "built", "4.1 s");
    io.warn("careful");
    io.step("warn", "live", "no public address", { final: true });
    io.step("ok", "live", "https://hello-app.acme.sproutboat.app · generation 1", { final: true });
    return { out, err };
  };

  test("the default prints head and status lines, hides info and detail, and sends warnings to stderr", () => {
    expect(run("normal")).toEqual({
      out: [
        "hello-app → acme",
        "… building         queued, position 1",
        "✓ built            4.1 s",
        "✓ live             https://hello-app.acme.sproutboat.app · generation 1",
      ],
      err: ["! careful", "! live             no public address"],
    });
  });

  test("--verbose adds info and detail lines", () => {
    expect(run("verbose").out).toEqual([
      "hello-app → acme",
      "route     https://hello-app.acme.sproutboat.app",
      "  | compiled",
      "… building         queued, position 1",
      "✓ built            4.1 s",
      "✓ live             https://hello-app.acme.sproutboat.app · generation 1",
    ]);
  });

  test("-q keeps errors and final lines only, and hides warnings and info", () => {
    expect(run("quiet")).toEqual({
      out: ["✓ live             https://hello-app.acme.sproutboat.app · generation 1"],
      err: ["! live             no public address"],
    });
  });

  test("info always prints for the dry-run plan unless quiet", () => {
    const out: string[] = [];
    const io = createCloudOutput(style("normal"), { out: (l) => out.push(l), err: () => {} });
    io.info("route", "on", { always: true });
    expect(out).toEqual(["route     on"]);
  });

  test("the colour rule: a terminal and no NO_COLOR; a pipe never has colour", () => {
    expect(colorWanted(true, {})).toBe(true);
    expect(colorWanted(true, { NO_COLOR: "1" })).toBe(false);
    expect(colorWanted(false, {})).toBe(false);
  });
});

const MAIN = join(import.meta.dir, "main.ts");
const CODE = "export default { fetch() { return new Response('hi'); } };\n";
const roots: string[] = [];
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function scratch(cloudUrl: string): Promise<{ configDir: string; project: string }> {
  const root = await mkdtemp(join(tmpdir(), "sb-deploy-report-"));
  roots.push(root);
  const configDir = join(root, "config");
  const project = join(root, "site");
  await mkdir(join(configDir, "sproutboat"), { recursive: true });
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "index.js"), CODE);
  await writeFile(
    join(project, "wrangler.jsonc"),
    `{ "name": "hello-app", "main": "src/index.js", "compatibility_date": "2026-11-25" }`,
  );
  await writeFile(
    join(configDir, "sproutboat", "profiles.json"),
    JSON.stringify({
      version: 2,
      activeProfile: "default",
      profiles: {
        default: {
          endpoint: cloudUrl,
          kind: "cloud",
          team: "acme",
          store: "file",
          teams: {
            acme: {
              token: FAKE_KEY,
              id: "org_acme",
              name: "Acme Inc",
              role: "developer",
              keyId: "key_7f2a",
              keyName: "CLI on testbox",
              store: "file",
            },
          },
        },
      },
    }),
  );
  return { configDir, project };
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
    CI: "",
    NO_COLOR: "1",
    ...extra,
  };
}

async function piped(
  configDir: string,
  project: string,
  args: string[],
  extra: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: project,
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
  project: string,
  args: string[],
  extra: Record<string, string> = {},
): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: project,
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

const header = (url: string): string => `profile   default  (active profile)\nendpoint  ${url}  (profile default)\n`;
const sourceHash = (cloud: ReturnType<typeof startFakeCloud>) => [...cloud.sources.keys()][0]!;
const sourceSha = (cloud: ReturnType<typeof startFakeCloud>) => sourceHash(cloud).slice(0, 12);
const expectNoEmojiOrDash = (text: string) => expect(text).not.toMatch(/\p{Extended_Pictographic}|\u2014|\u2013/u);
const expectedDefault = (url: string, sha: string): string =>
  header(url) +
  [
    "hello-app → acme",
    "✓ bundled          src/index.js · 1 KiB",
    `✓ uploaded         index.js ${sha} · 1 KiB`,
    "… building         queued, position 1",
    "✓ built            4.1 s · peak memory 742 MB",
    "✓ live             https://hello-app.acme.sproutboat.app · generation 1",
    "",
  ].join("\n");

describe("deploy report end to end against the fake Cloud", () => {
  test("default: head and status lines; the header only for a non-default endpoint; no build logs", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const { configDir, project } = await scratch(cloud.url);
      const run = await piped(configDir, project, ["deploy"]);
      expect(run).toEqual({ code: 0, stdout: expectedDefault(cloud.url, sourceSha(cloud)), stderr: "" });
      expectNoEmojiOrDash(run.stdout + run.stderr);
    } finally {
      cloud.stop();
    }
  });

  test("-q keeps only the final live line", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const { configDir, project } = await scratch(cloud.url);
      const run = await piped(configDir, project, ["deploy", "-q"]);
      expect(run).toEqual({
        code: 0,
        stdout: "✓ live             https://hello-app.acme.sproutboat.app · generation 1\n",
        stderr: "",
      });
    } finally {
      cloud.stop();
    }
  });

  test("--verbose adds the plan detail, the build log lines and the apply note", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const { configDir, project } = await scratch(cloud.url);
      const run = await piped(configDir, project, ["deploy", "--verbose"]);
      expect(run).toEqual({
        code: 0,
        stdout:
          header(cloud.url) +
          [
            "hello-app → acme",
            "route     https://hello-app.acme.sproutboat.app  (workers_dev is on by default: the config declares no routes)",
            "build     in the Cloud: your bundle and its metadata go up as they are, the Cloud emits and compiles them",
            "✓ bundled          src/index.js · 1 KiB",
            `✓ uploaded         index.js ${sourceSha(cloud)} · 1 KiB`,
            `hash      index.js ${sourceHash(cloud)}`,
            "… building         queued, position 1",
            "  | porffor: compiled in 1.0 s",
            "  | Compiled in 4.1 s",
            "✓ built            4.1 s · peak memory 742 MB",
            "apply     record generation 1 written; waiting for a host to apply it",
            "✓ live             https://hello-app.acme.sproutboat.app · generation 1",
            "",
          ].join("\n"),
        stderr: "",
      });
    } finally {
      cloud.stop();
    }
  });

  test("NO_COLOR on a terminal prints the same text and symbols as a pipe, with no escape code", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const { configDir, project } = await scratch(cloud.url);
      const terminal = await onTerminal(configDir, project, ["deploy"], { NO_COLOR: "1" });
      expect(terminal).toEqual({ code: 0, out: expectedDefault(cloud.url, sourceSha(cloud)) });
      expect(terminal.out).not.toContain("\x1b");
      expectNoEmojiOrDash(terminal.out);
    } finally {
      cloud.stop();
    }
  });

  test("colour on a terminal paints only marks and dims values, with no red", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const { configDir, project } = await scratch(cloud.url);
      const terminal = await onTerminal(configDir, project, ["deploy"], { NO_COLOR: "" });
      expect(terminal.code).toBe(0);
      expect(terminal.out).toContain("\x1b[92m✓\x1b[0m bundled          \x1b[2msrc/index.js · 1 KiB\x1b[0m");
      expect(terminal.out).toContain("\x1b[2mqueued, position 1\x1b[0m");
      expect(terminal.out).not.toContain("\x1b[31m");
    } finally {
      cloud.stop();
    }
  });

  test("--dry-run prints the plan without duplicate team or endpoint lines and uploads nothing", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const { configDir, project } = await scratch(cloud.url);
      const run = await piped(configDir, project, ["deploy", "--dry-run"]);
      expect(run).toEqual({
        code: 0,
        stdout:
          header(cloud.url) +
          [
            "hello-app → acme",
            "route     https://hello-app.acme.sproutboat.app  (workers_dev is on by default: the config declares no routes)",
            "build     in the Cloud: your bundle and its metadata go up as they are, the Cloud emits and compiles them",
            "✓ dry run          nothing built or uploaded",
            "",
          ].join("\n"),
        stderr: "",
      });
      expect(run.stdout.match(/^endpoint  /gm)).toHaveLength(1);
      expect(run.stdout).not.toContain("team      acme");
      expect(cloud.calls.filter((call) => call.method !== "GET")).toEqual([]);
    } finally {
      cloud.stop();
    }
  });

  test("--verbose with -q is a usage error, exit 2", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const { configDir, project } = await scratch(cloud.url);
      const run = await piped(configDir, project, ["deploy", "--verbose", "-q"]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("--verbose and -q cannot be used together");
    } finally {
      cloud.stop();
    }
  });
});
