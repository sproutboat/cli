import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_VERSION } from "./report";

const MAIN = join(import.meta.dir, "main.ts");
const NEUTRAL = "install the latest the way you installed it";
const NEW = "9.9.9";

let configDir: string;
let project: string;

async function seed(directory: string, extra: Record<string, number> = {}): Promise<void> {
  await mkdir(join(directory, "sproutboat"), { recursive: true });
  await writeFile(
    join(directory, "sproutboat", "update-check.json"),
    JSON.stringify({ checkedAt: Date.now(), latest: NEW, ...extra }),
  );
}

type Run = { out: string; stdout: string; stderr: string; exit: number };

/** On a terminal: one stream, as a person sees it. */
async function onTerminal(args: string[], env: Record<string, string> = {}, directory = configDir): Promise<Run> {
  const chunks: string[] = [];
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: project,
    env: { ...process.env, SPROUTBOAT_CONFIG_DIR: directory, CI: "", NO_COLOR: "1", ...env },
    terminal: { cols: 100, rows: 30, data: (_terminal, data) => void chunks.push(new TextDecoder().decode(data)) },
  });
  const exit = await child.exited;
  const out = chunks.join("").replaceAll("\r\n", "\n");
  return { out, stdout: out, stderr: "", exit };
}

/** Piped: both streams separate, as a script sees them. */
async function piped(args: string[], env: Record<string, string> = {}): Promise<Run> {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: project,
    env: { ...process.env, SPROUTBOAT_CONFIG_DIR: configDir, CI: "", NO_COLOR: "1", ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out: stdout + stderr, stdout, stderr, exit };
}

beforeAll(async () => {
  configDir = await mkdtemp(join(tmpdir(), "sb-banner-"));
  project = await mkdtemp(join(tmpdir(), "sb-banner-project-"));
  await seed(configDir);
});
afterAll(async () => {
  await rm(configDir, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

const TAGGED = [`sproutboat ${CLI_VERSION} (update available ${NEW})`, `  update: ${NEUTRAL}`];

describe("--version", () => {
  test("on a terminal: the version line with the tag, then the bare version", async () => {
    const { out } = await onTerminal(["--version"]);
    expect(out).toBe(`${TAGGED.join("\n")}\nsproutboat ${CLI_VERSION}\n`);
  });

  test("on a terminal with colour: only the new version is green and there is no red", async () => {
    const { out } = await onTerminal(["--version"], { NO_COLOR: "" });
    expect(out).toContain(`\x1b[32m${NEW}\x1b[0m`);
    expect(out).not.toContain("\x1b[31m");
  });

  test("-q prints the bare version only", async () => {
    expect((await onTerminal(["--version", "-q"])).out).toBe(`sproutboat ${CLI_VERSION}\n`);
  });

  test("piped: the bare version on stdout, nothing on stderr", async () => {
    const { stdout, stderr } = await piped(["--version"]);
    expect(stdout).toBe(`sproutboat ${CLI_VERSION}\n`);
    expect(stderr).toBe("");
  });

  test("with no update the banner is the version line alone", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sb-banner-current-"));
    try {
      await mkdir(join(directory, "sproutboat"));
      await writeFile(
        join(directory, "sproutboat", "update-check.json"),
        JSON.stringify({ checkedAt: Date.now(), latest: CLI_VERSION }),
      );
      const { out } = await onTerminal(["--version"], {}, directory);
      expect(out).toBe(`sproutboat ${CLI_VERSION}\nsproutboat ${CLI_VERSION}\n`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("bare sproutboat", () => {
  test("on a terminal the version line, with the tag, comes before the command list", async () => {
    const { out } = await onTerminal([]);
    expect(out.split("\n").slice(0, 2)).toEqual(TAGGED);
    expect(out).toContain("USAGE");
  });

  test("piped, the help is the same text without a version line", async () => {
    const { stdout, stderr } = await piped([]);
    expect(stdout.startsWith("sproutboat — ")).toBe(true);
    expect(stderr).toBe("");
  });
});

describe("a command that prints a report", () => {
  test("shows the notice once, then stays quiet for the rest of the day", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sb-banner-daily-"));
    try {
      await seed(directory);
      const first = await onTerminal(["check", "--cwd", project], {}, directory);
      expect(first.out.split("\n").slice(0, 2)).toEqual(TAGGED);
      const second = await onTerminal(["check", "--cwd", project], {}, directory);
      expect(second.out).not.toContain("update available");
      expect(second.out).not.toContain("update:");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("shows it again after a day", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sb-banner-next-day-"));
    try {
      await seed(directory, { notifiedAt: Date.now() - 25 * 60 * 60 * 1000 });
      const { out } = await onTerminal(["check", "--cwd", project], {}, directory);
      expect(out.split("\n").slice(0, 2)).toEqual(TAGGED);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("-q, --json and SPROUTBOAT_NO_UPDATE_CHECK print nothing extra", async () => {
    for (const [args, env] of [
      [["check", "--cwd", project, "-q"], {}],
      [["check", "--cwd", project, "--json"], {}],
      [["check", "--cwd", project], { SPROUTBOAT_NO_UPDATE_CHECK: "1" }],
    ] as const) {
      const { out } = await onTerminal([...args], { ...env });
      expect(out).not.toContain("update available");
    }
  });

  test("piped: no notice on either stream", async () => {
    const { out } = await piped(["check", "--cwd", project]);
    expect(out).not.toContain("update available");
    expect(out).not.toContain("update:");
  });
});

describe("a data command", () => {
  test("prints nothing extra on a terminal", async () => {
    const { out } = await onTerminal(["complete", "bash"]);
    expect(out).not.toContain("update available");
    expect(out.startsWith("_sproutboat_complete()")).toBe(true);
  });
});
