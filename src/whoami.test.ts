import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import { formatFailure, refusedEnvKey, refusedKey } from "./failure";
import { formatWhoami, type WhoamiTeam } from "./whoami-output";
import { profileFixture } from "./test-store";

const MAIN = join(import.meta.dir, "main.ts");
const SIDE_KEY = "sbk_sidekey0123456789";
const BAD_KEY = "sbk_revoked0123456789";
const OTHER_BAD_KEY = "sbk_expired0123456789";

const roots: string[] = [];
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

type SeedTeam = { token: string; role?: string; keyName?: string };

async function scratch(seed?: {
  apiUrl: string;
  teams: Record<string, SeedTeam>;
  defaultTeam?: string;
}): Promise<{ configDir: string; project: string }> {
  const root = await mkdtemp(join(tmpdir(), "sb-whoami-"));
  roots.push(root);
  const configDir = join(root, "config");
  const project = join(root, "site");
  await mkdir(join(configDir, "sproutboat"), { recursive: true });
  await mkdir(project, { recursive: true });
  if (seed) {
    const teams: Record<
      string,
      { token: string; id: string; name: string; role: string; keyId: string; keyName: string }
    > = {};
    for (const [slug, team] of Object.entries(seed.teams))
      teams[slug] = {
        token: team.token,
        id: `org_${slug}`,
        name: slug === "side" ? "Side Project" : "Acme Inc",
        role: team.role ?? "developer",
        keyId: `key_${slug}7f2a`,
        keyName: team.keyName ?? `CLI on ${slug}`,
      };
    const defaultSlug = seed.defaultTeam ?? Object.keys(seed.teams)[0]!;
    await writeFile(
      join(configDir, "sproutboat", "profiles.json"),
      JSON.stringify(profileFixture(seed.apiUrl, teams, { defaultTeam: defaultSlug })),
    );
  }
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
    SPROUTBOAT_INSECURE_STORAGE: "1",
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
      cols: 120,
      rows: 30,
      data: (_terminal, data) => void chunks.push(new TextDecoder().decode(data)),
    },
  });
  const code = await child.exited;
  return { code, out: chunks.join("").replaceAll("\r\n", "\n") };
}

const header = (url: string): string => `profile   default  (active profile)\nendpoint  ${url}  (profile default)\n`;

const plain = { color: false };
const team = (name: string, overrides: Partial<WhoamiTeam> = {}): WhoamiTeam => ({
  team: name,
  role: "developer",
  keyName: `CLI on ${name}`,
  state: "ok",
  isDefault: false,
  ...overrides,
});

function split(lines: ReturnType<typeof formatWhoami>) {
  return {
    out: lines.filter((line) => line.stream === "out").map((line) => line.text),
    err: lines.filter((line) => line.stream === "err").map((line) => line.text),
  };
}

describe("formatWhoami", () => {
  test("one stored team ok: one line with team, role and key name", () => {
    expect(split(formatWhoami([team("acme", { isDefault: true })], plain))).toEqual({
      out: ["✓ acme  developer · CLI on acme"],
      err: [],
    });
  });

  test("two teams ok: one line each and the default team", () => {
    expect(
      split(
        formatWhoami(
          [
            team("acme", { name: "Acme Inc", isDefault: true }),
            team("side", { name: "Side Project", role: "admin", keyName: "CLI on side" }),
          ],
          plain,
        ),
      ),
    ).toEqual({
      out: [
        "✓ acme (Acme Inc)      developer · CLI on acme",
        "✓ side (Side Project)  admin · CLI on side",
        "  default   acme",
      ],
      err: [],
    });
  });

  test("one refused: the ok team, default and email on stdout, the refused team and next command on stderr", () => {
    expect(
      split(
        formatWhoami([team("acme", { isDefault: true }), team("side", { state: "refused" })], plain, {
          email: "robin@example.test",
        }),
      ),
    ).toEqual({
      out: ["✓ acme  developer · CLI on acme", "  default   acme", "  email     robin@example.test"],
      err: ["✗ side  key refused: it was revoked or has expired", "  next: sproutboat login --account side"],
    });
  });

  test("all refused: default on stdout, every team has its own refused line and next command on stderr", () => {
    expect(
      split(
        formatWhoami([team("acme", { state: "refused", isDefault: true }), team("side", { state: "refused" })], plain),
      ),
    ).toEqual({
      out: ["  default   acme"],
      err: [
        "✗ acme  key refused: it was revoked or has expired",
        "  next: sproutboat login --account acme",
        "✗ side  key refused: it was revoked or has expired",
        "  next: sproutboat login --account side",
      ],
    });
  });

  test("team display names align in the team column and email prints after the team lines", () => {
    expect(
      split(
        formatWhoami(
          [
            team("acme", { name: "Acme Inc", isDefault: true }),
            team("side", { name: "Side Project", role: "admin", keyName: "CLI on side" }),
          ],
          plain,
          { email: "robin@example.test" },
        ),
      ),
    ).toEqual({
      out: [
        "✓ acme (Acme Inc)      developer · CLI on acme",
        "✓ side (Side Project)  admin · CLI on side",
        "  default   acme",
        "  email     robin@example.test",
      ],
      err: [],
    });
  });

  test("unreachable: an amber ! line on stderr, not a red error", () => {
    expect(split(formatWhoami([team("acme", { state: "unreachable", isDefault: true })], plain))).toEqual({
      out: [],
      err: ["! acme  could not check the key: the Cloud was unreachable"],
    });
  });

  test("colour paints only the mark and the values, and resets right after", () => {
    const okLines = formatWhoami(
      [team("acme", { name: "Acme Inc", isDefault: true })],
      { color: true },
      {
        email: "robin@example.test",
      },
    );
    expect(okLines.map((line) => line.text)).toEqual([
      "\x1b[92m✓\x1b[0m acme (Acme Inc)  \x1b[2mdeveloper · CLI on acme\x1b[0m",
      "  email     \x1b[2mrobin@example.test\x1b[0m",
    ]);
    const refusedLines = formatWhoami([team("acme", { state: "refused", isDefault: true })], { color: true });
    expect(refusedLines.map((line) => line.text)).toEqual([
      "\x1b[31m✗\x1b[0m acme  key refused: it was revoked or has expired",
      "  next: sproutboat login --account acme",
    ]);
    const unreachableLines = formatWhoami([team("acme", { state: "unreachable" })], { color: true });
    expect(unreachableLines.map((line) => line.text)).toEqual([
      "\x1b[33m!\x1b[0m acme  could not check the key: the Cloud was unreachable",
    ]);
  });

  test("has no emoji, em dash or en dash", () => {
    const text = formatWhoami(
      [team("acme", { isDefault: true }), team("side", { state: "refused" }), team("third", { state: "unreachable" })],
      plain,
    )
      .map((line) => line.text)
      .join("\n");
    expect(text).not.toMatch(/\p{Extended_Pictographic}|—|–/u);
  });
});

describe("shared key refusal failures", () => {
  test("the stored key shape is three exact lines", () => {
    expect(formatFailure(refusedKey("acme", "dash.sproutboat.com"), plain)).toEqual([
      "✗ the key for team acme was refused by dash.sproutboat.com",
      "  it was revoked or has expired",
      "  next: sproutboat login --account acme",
    ]);
  });

  test("the environment key shape names the variable and points to Settings, API keys", () => {
    expect(formatFailure(refusedEnvKey("SPROUTBOAT_API_TOKEN", "dash.sproutboat.com"), plain)).toEqual([
      "✗ SPROUTBOAT_API_TOKEN was refused by dash.sproutboat.com",
      "  the key was revoked or has expired",
      "  next: create a new key under Settings, API keys, and update the variable",
    ]);
  });
});

describe("whoami end to end", () => {
  test("not logged in with the default endpoint: no header, one failure on stderr", async () => {
    const { configDir, project } = await scratch();
    const run = await piped(configDir, project, ["whoami"]);
    expect(run).toEqual({
      code: 1,
      stdout: "",
      stderr: "✗ not logged in\n  next: sproutboat login\n",
    });
  });

  test("one team ok, piped and on a terminal with NO_COLOR: the same exact lines", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch({
        apiUrl: cloud.url,
        teams: { acme: { token: FAKE_KEY, role: "developer", keyName: "CLI on testbox" } },
      });
      const run = await piped(configDir, project, ["whoami"]);
      expect(run).toEqual({
        code: 0,
        stdout: `${header(cloud.url)}✓ acme (Acme Inc)  developer · CLI on testbox (older key, id ends 7f2a)\n  email     robin@example.test\n  store     plain file at ${join(configDir, "sproutboat", "profiles.json")}\n`,
        stderr: "",
      });
      const terminal = await onTerminal(configDir, project, ["whoami"]);
      expect(terminal).toEqual({ code: 0, out: run.stdout });
    } finally {
      cloud.stop();
    }
  });

  test("on a terminal with colour: green mark only and dim values", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch({
        apiUrl: cloud.url,
        teams: { acme: { token: FAKE_KEY, role: "developer", keyName: "CLI on testbox" } },
      });
      const terminal = await onTerminal(configDir, project, ["whoami"], { NO_COLOR: "" });
      expect(terminal.code).toBe(0);
      expect(terminal.out).toContain(
        "\x1b[92m✓\x1b[0m acme (Acme Inc)  \x1b[2mdeveloper · CLI on testbox (older key, id ends 7f2a)\x1b[0m",
      );
      expect(terminal.out).toContain("  email     \x1b[2mrobin@example.test\x1b[0m");
      expect(terminal.out).not.toContain("\x1b[31m");
    } finally {
      cloud.stop();
    }
  });

  test("two stored teams: both keys are checked in parallel and the default is named", async () => {
    const cloud = startFakeCloud({
      keys: { [SIDE_KEY]: { slug: "side", name: "Side Project", keyName: "CLI on side" } },
    });
    try {
      const { configDir, project } = await scratch({
        apiUrl: cloud.url,
        defaultTeam: "acme",
        teams: {
          acme: { token: FAKE_KEY, role: "developer", keyName: "CLI on testbox" },
          side: { token: SIDE_KEY, role: "admin", keyName: "CLI on side" },
        },
      });
      const run = await piped(configDir, project, ["whoami"]);
      expect(run).toEqual({
        code: 0,
        stdout: [
          header(cloud.url) +
            "✓ acme (Acme Inc)      developer · CLI on testbox (older key, id ends 7f2a)\n✓ side (Side Project)  admin · CLI on side (older key, id ends 7f2a)",
          "  default   acme",
          "  email     robin@example.test",
          `  store     plain file at ${join(configDir, "sproutboat", "profiles.json")}`,
          "",
        ].join("\n"),
        stderr: "",
      });
      expect(cloud.calls.filter((call) => call.path === "/v1/whoami")).toHaveLength(2);
    } finally {
      cloud.stop();
    }
  });

  test("one refused: the ok line, default and email on stdout, the refused team and next command on stderr, exit 1", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch({
        apiUrl: cloud.url,
        defaultTeam: "acme",
        teams: {
          acme: { token: FAKE_KEY, role: "developer", keyName: "CLI on testbox" },
          side: { token: BAD_KEY, role: "developer", keyName: "CLI on side" },
        },
      });
      const run = await piped(configDir, project, ["whoami"]);
      expect(run).toEqual({
        code: 1,
        stdout: [
          header(cloud.url) + "✓ acme (Acme Inc)      developer · CLI on testbox (older key, id ends 7f2a)",
          "  default   acme",
          "  email     robin@example.test",
          `  store     plain file at ${join(configDir, "sproutboat", "profiles.json")}`,
          "",
        ].join("\n"),
        stderr:
          "✗ side (Side Project)  key refused: it was revoked or has expired\n  next: sproutboat login --account side\n",
      });
    } finally {
      cloud.stop();
    }
  });

  test("all refused: default on stdout, every team on stderr, exit 1", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch({
        apiUrl: cloud.url,
        defaultTeam: "acme",
        teams: {
          acme: { token: BAD_KEY, role: "developer", keyName: "CLI on testbox" },
          side: { token: OTHER_BAD_KEY, role: "developer", keyName: "CLI on side" },
        },
      });
      const run = await piped(configDir, project, ["whoami"]);
      expect(run).toEqual({
        code: 1,
        stdout: `${header(cloud.url)}  default   acme\n  store     plain file at ${join(configDir, "sproutboat", "profiles.json")}\n`,
        stderr: [
          "✗ acme (Acme Inc)      key refused: it was revoked or has expired",
          "  next: sproutboat login --account acme",
          "✗ side (Side Project)  key refused: it was revoked or has expired",
          "  next: sproutboat login --account side",
          "",
        ].join("\n"),
      });
    } finally {
      cloud.stop();
    }
  });

  test("one stored team refused: the shared three-line failure names the host", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch({
        apiUrl: cloud.url,
        teams: { acme: { token: BAD_KEY, role: "developer", keyName: "CLI on testbox" } },
      });
      const host = new URL(cloud.url).host;
      const run = await piped(configDir, project, ["whoami"]);
      expect(run).toEqual({
        code: 1,
        stdout: header(cloud.url),
        stderr: [
          `✗ the key for team acme was refused by ${host}`,
          "  it was revoked or has expired",
          "  next: sproutboat login --account acme",
          "",
        ].join("\n"),
      });
    } finally {
      cloud.stop();
    }
  });

  test("environment token ok: names the variable and says the stored login is not used", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch();
      const run = await piped(configDir, project, ["whoami"], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
      });
      expect(run).toEqual({
        code: 0,
        stdout: [
          "profile   -  (nothing stored for this endpoint; the credential comes from SPROUTBOAT_API_TOKEN)",
          `endpoint  ${cloud.url}  (SPROUTBOAT_API_URL)`,
          "✓ acme (Acme Inc)  CLI on testbox",
          "  email     robin@example.test",
          "  store     environment (SPROUTBOAT_API_TOKEN; the stored login is not used)",
          "",
        ].join("\n"),
        stderr: "",
      });
    } finally {
      cloud.stop();
    }
  });

  test("environment token refused: names the variable and points to Settings, API keys", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch();
      const host = new URL(cloud.url).host;
      const run = await piped(configDir, project, ["whoami"], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: BAD_KEY,
      });
      expect(run).toEqual({
        code: 1,
        stdout: [
          "profile   -  (nothing stored for this endpoint; the credential comes from SPROUTBOAT_API_TOKEN)",
          `endpoint  ${cloud.url}  (SPROUTBOAT_API_URL)`,
          "",
        ].join("\n"),
        stderr: [
          `✗ SPROUTBOAT_API_TOKEN was refused by ${host}`,
          "  the key was revoked or has expired",
          "  next: create a new key under Settings, API keys, and update the variable",
          "",
        ].join("\n"),
      });
    } finally {
      cloud.stop();
    }
  });

  test("unreachable Cloud: an amber ! line on stderr, exit 1", async () => {
    const cloud = startFakeCloud();
    const url = cloud.url;
    const { configDir, project } = await scratch({
      apiUrl: url,
      teams: { acme: { token: FAKE_KEY, role: "developer", keyName: "CLI on testbox" } },
    });
    cloud.stop();
    const run = await piped(configDir, project, ["whoami"]);
    expect(run).toEqual({
      code: 1,
      stdout: `${header(url)}  store     plain file at ${join(configDir, "sproutboat", "profiles.json")}\n`,
      stderr: "! acme (Acme Inc)  could not check the key: the Cloud was unreachable\n",
    });
  });
});
