/**
 * One store replaces credentials.json and profiles.json. Older pinned CLIs lose the login after a migration
 * (owner decision 2026-12-15, release note); unmigrated version 1 files are still read and moved by the first login command.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isString, jsonObject } from "./json";
import { activeApiUrl, listProfiles, saveTeam, type TeamInput } from "./credentials";

const CLOUD = "https://dash.sproutboat.com";
const LOCAL = "http://localhost:8787";

/** 0.53's reader: version 1 only, a token per endpoint, a machine-wide active endpoint. */
type OldView = { active: string | undefined; token(apiUrl: string): string | undefined; endpoints: string[] };
function oldCli(text: string): OldView {
  const none: OldView = { active: undefined, token: () => undefined, endpoints: [] };
  const input = jsonObject(JSON.parse(text));
  const profiles = input && jsonObject(input.profiles);
  if (!input || input.version !== 1 || !profiles) return none;
  const tokens: Record<string, string> = {};
  for (const [apiUrl, value] of Object.entries(profiles)) {
    const token = jsonObject(value)?.token;
    if (!isString(token)) return none;
    tokens[apiUrl] = token;
  }
  return {
    active: isString(input.activeApiUrl) ? input.activeApiUrl : undefined,
    token: (apiUrl) => tokens[apiUrl],
    endpoints: Object.keys(tokens),
  };
}

let root: string;
let directory: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-compat-"));
  process.env.SPROUTBOAT_CONFIG_DIR = root;
  process.env.SPROUTBOAT_INSECURE_STORAGE = "1";
  directory = join(root, "sproutboat");
  await mkdir(directory, { recursive: true });
});
afterEach(async () => {
  delete process.env.SPROUTBOAT_CONFIG_DIR;
  delete process.env.SPROUTBOAT_INSECURE_STORAGE;
  await rm(root, { recursive: true, force: true });
});

const team = (slug: string, token: string): TeamInput => ({
  token,
  id: `org_${slug}`,
  name: slug,
  role: "owner",
  keyId: "key_7f2a",
  keyName: "CLI on testbox",
});

describe("the one store and older pinned CLIs", () => {
  test("a new login writes only profiles.json; an older CLI finds no credentials.json and sees no login", async () => {
    await saveTeam(CLOUD, "acme", team("acme", "cloud-token"));
    expect(await readdir(directory)).toEqual(["profiles.json"]);
    await expect(readFile(join(directory, "credentials.json"), "utf8")).rejects.toThrow();
    const file = JSON.parse(await readFile(join(directory, "profiles.json"), "utf8"));
    expect(file.version).toBe(2);
    expect(file.profiles.default.endpoint).toBe(CLOUD);
    expect(file.profiles.default.teams.acme.token).toBe("cloud-token");
  });

  test("an old version 1 credentials.json is read until the first command that needs a login migrates it", async () => {
    const original = JSON.stringify({
      version: 1,
      activeApiUrl: LOCAL,
      profiles: { [LOCAL]: { token: "community-token" }, [CLOUD]: { token: "cloud-token" } },
    });
    await writeFile(join(directory, "credentials.json"), original);
    expect(await activeApiUrl()).toBe(LOCAL);
    expect((await listProfiles()).map((entry) => entry.name)).toEqual(["default", "dash.sproutboat.com"]);
    expect(await readFile(join(directory, "credentials.json"), "utf8")).toBe(original);
    expect(oldCli(original).token(CLOUD)).toBe("cloud-token");
  });
});
