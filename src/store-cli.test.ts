import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";

const MAIN = join(import.meta.dir, "main.ts");
let root: string;
let configDir: string;
let project: string;
const cloud = startFakeCloud();

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-store-cli-"));
  configDir = join(root, "config");
  project = join(root, "site");
  await mkdir(join(configDir, "sproutboat"), { recursive: true });
  await mkdir(project, { recursive: true });
});

afterAll(async () => {
  cloud.stop();
  await rm(root, { recursive: true, force: true });
});

function cliEnv(extra: Record<string, string> = {}) {
  const env = { ...process.env };
  for (const name of [
    "SPROUTBOAT_API_URL",
    "SPROUTBOAT_API_TOKEN",
    "SPROUTBOAT_TOKEN",
    "SPROUTBOAT_PROFILE",
    "SPROUTBOAT_ACCOUNT",
    "SPROUTBOAT_INSECURE_STORAGE",
  ])
    delete env[name];
  return {
    ...env,
    SPROUTBOAT_CONFIG_DIR: configDir,
    SPROUTBOAT_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    CI: "",
    ...extra,
  };
}

async function cli(args: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: project,
    env: cliEnv(extra),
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

const storePath = () => join(configDir, "sproutboat", "profiles.json");

describe("login, whoami, profile list and logout with the one plain-file store", () => {
  test("login --token --insecure-storage, whoami store line, profile list table, profile team and logout", async () => {
    const login = await cli(["login", "--api-url", cloud.url, "--token", FAKE_KEY, "--insecure-storage"]);
    expect(login.code).toBe(0);
    expect(login.stderr).toBe("");
    expect(login.stdout).toContain("saved the key for acme");

    const who = await cli(["whoami"]);
    expect(who.code).toBe(0);
    expect(who.stdout).toContain(
      "✓ acme (Acme Inc)  CLI on testbox (older key, id ends 7f2a)\n  email     robin@example.test\n",
    );
    expect(who.stdout).toContain(`  store     plain file at ${storePath()}\n`);

    const listed = await cli(["profile", "list"]);
    const host = new URL(cloud.url).host;
    expect(listed.code).toBe(0);
    expect(listed.stdout.split("\n")).toEqual([
      `  NAME     ENDPOINT${" ".repeat(Math.max(0, host.length - 8))}  TEAMS  STORE`,
      `* default  ${host}  acme   file`,
      "* is the default profile. Use --profile <name> for one command.",
      "",
    ]);

    const saved = JSON.parse(await readFile(storePath(), "utf8"));
    saved.profiles.default.teams.side = {
      id: "org_side",
      name: "Side Project",
      role: "developer",
      keyId: "key_side7f2a",
      keyName: "CLI on testbox",
      store: "file",
      token: "sbk_side_refused",
    };
    await writeFile(storePath(), JSON.stringify(saved, null, 2));
    const team = await cli(["profile", "team", "side"]);
    expect(team.code).toBe(0);
    expect(team.stdout).toBe("✓ saved            default team side\n");
    expect(JSON.parse(await readFile(storePath(), "utf8")).profiles.default.team).toBe("side");
    expect((await cli(["profile", "team", "nope"])).code).toBe(1);
    // Restore acme as the default team so logout removes acme first.
    await cli(["profile", "team", "acme"]);

    const out = await cli(["logout"]);
    expect(out.code).toBe(0);
    expect(out.stdout).toBe(
      [
        "profile   default  (active profile)",
        `endpoint  ${cloud.url}  (profile default)`,
        "✓ revoked          CLI on testbox (older key, id ends 7f2a) on the server",
        "✓ removed          the key from the plain file",
        "✓ logged out       acme",
        "  still logged in to side: sproutboat logout --account side",
        "",
      ].join("\n"),
    );
    expect(out.stderr).toBe("");
    expect((await cli(["whoami"])).code).toBe(1);
  });
});
