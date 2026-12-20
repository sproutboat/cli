import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeApiUrl,
  activeProfileName,
  applyMigration,
  forgetToken,
  listProfiles,
  markChecked,
  profileNameForUrl,
  readMigrationState,
  savedProfile,
  savedProfileName,
  savedToken,
  saveTeam,
  saveToken,
  selectProfile,
  setDefaultTeam,
  useProfile,
  type TeamInput,
} from "./credentials";
import type { Keychain } from "./keychain";

const CLOUD = "https://dash.sproutboat.com";
const LOCAL = "http://localhost:8787";
const team = (slug: string, token = `sbk_${slug}`): TeamInput => ({
  token,
  id: `org_${slug}`,
  name: slug.toUpperCase(),
  role: "developer",
  keyId: `key_${slug}7f2a`,
  keyName: `CLI on macbook-air.local (2026-12-15, 4k7f)`,
});

function memoryKeychain(fail = false) {
  const items = new Map<string, string>();
  const calls: string[] = [];
  const backend: Keychain = {
    async get(name) {
      calls.push(`get ${name}`);
      if (fail) throw new Error("no keychain");
      return items.get(name) ?? null;
    },
    async set(name, value) {
      calls.push(`set ${name}`);
      if (fail) throw new Error("no keychain");
      items.set(name, value);
    },
    async delete(name) {
      calls.push(`delete ${name}`);
      if (fail) throw new Error("no keychain");
      items.delete(name);
    },
  };
  return { items, calls, backend };
}

let root: string;
let directory: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-profiles-"));
  process.env.SPROUTBOAT_CONFIG_DIR = root;
  directory = join(root, "sproutboat");
  await mkdir(directory, { recursive: true });
  selectProfile(undefined);
});
afterEach(async () => {
  selectProfile(undefined);
  delete process.env.SPROUTBOAT_CONFIG_DIR;
  delete process.env.SPROUTBOAT_INSECURE_STORAGE;
  await rm(root, { recursive: true, force: true });
});

describe("the one metadata file and the keychain", () => {
  test("a keychain login keeps the token out of logins.json, under service sproutboat-cli and host/team", async () => {
    const keychain = memoryKeychain();
    const saved = await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend });
    expect(saved).toMatchObject({ profile: "default", store: "keychain", item: "dash.sproutboat.com/acme" });
    expect(keychain.items.get("dash.sproutboat.com/acme")).toBe("sbk_acme");
    const raw = await readFile(join(directory, "logins.json"), "utf8");
    expect(raw).not.toContain("sbk_acme");
    expect(JSON.parse(raw)).toMatchObject({
      version: 2,
      activeProfile: "default",
      profiles: {
        default: {
          endpoint: CLOUD,
          kind: "cloud",
          team: "acme",
          store: "keychain",
          teams: { acme: { store: "keychain", keyName: team("acme").keyName } },
        },
      },
    });
    expect(JSON.parse(raw).profiles.default.teams.acme.token).toBeUndefined();
    expect(await savedToken(CLOUD, "acme", { keychain: keychain.backend })).toBe("sbk_acme");
    expect(await readdir(directory)).toEqual(["logins.json"]);
    expect((await stat(join(directory, "logins.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
  });

  test("several teams keep one keychain item each and the newest is the default", async () => {
    const keychain = memoryKeychain();
    await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend });
    await saveTeam(CLOUD, "beta", team("beta"), { keychain: keychain.backend });
    expect([...keychain.items.keys()].sort()).toEqual(["dash.sproutboat.com/acme", "dash.sproutboat.com/beta"]);
    const profile = await savedProfile(CLOUD);
    expect(profile?.team).toBe("beta");
    expect(Object.keys(profile?.teams ?? {})).toEqual(["acme", "beta"]);
    expect(await savedToken(CLOUD, "acme", { keychain: keychain.backend })).toBe("sbk_acme");
    expect(await savedToken(CLOUD, "beta", { keychain: keychain.backend })).toBe("sbk_beta");
    expect(await activeProfileName()).toBe("default");
    expect(await activeApiUrl()).toBe(CLOUD);
  });

  test("when the keychain throws, the key goes into logins.json in plain text with a warning result", async () => {
    const keychain = memoryKeychain(true);
    const saved = await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend });
    expect(saved).toMatchObject({ store: "file", fallback: true, forced: false });
    const raw = JSON.parse(await readFile(join(directory, "logins.json"), "utf8"));
    expect(raw.profiles.default.store).toBe("file");
    expect(raw.profiles.default.teams.acme).toMatchObject({ store: "file", token: "sbk_acme" });
    expect(await savedToken(CLOUD, "acme")).toBe("sbk_acme");
  });

  test("insecure storage forces the plain file on purpose and does not touch the keychain", async () => {
    const keychain = memoryKeychain();
    const saved = await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend, insecure: true });
    expect(saved).toMatchObject({ store: "file", fallback: false, forced: true });
    expect(keychain.calls).toEqual([]);
    expect(await savedToken(CLOUD, "acme")).toBe("sbk_acme");
    process.env.SPROUTBOAT_INSECURE_STORAGE = "1";
    const viaEnv = await saveTeam(LOCAL, "side", team("side"), { keychain: keychain.backend });
    expect(viaEnv).toMatchObject({ store: "file", fallback: false, forced: true });
    expect(keychain.calls).toEqual([]);
  });

  test("a keychain item that vanished names the login command", async () => {
    const keychain = memoryKeychain();
    await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend });
    keychain.items.clear();
    await expect(savedToken(CLOUD, "acme", { keychain: keychain.backend })).rejects.toThrow(
      "sproutboat login --account acme",
    );
  });

  test("logout removes that team's keychain item and metadata, and leaves the other team alone", async () => {
    const keychain = memoryKeychain();
    await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend });
    await saveTeam(CLOUD, "beta", team("beta"), { keychain: keychain.backend });
    expect(await forgetToken(CLOUD, "beta", { keychain: keychain.backend })).toMatchObject({
      removed: true,
      remaining: ["acme"],
    });
    expect(keychain.items.has("dash.sproutboat.com/beta")).toBe(false);
    expect(keychain.items.has("dash.sproutboat.com/acme")).toBe(true);
    expect((await savedProfile(CLOUD))?.team).toBe("acme");
    expect(await forgetToken(CLOUD, "nope", { keychain: keychain.backend })).toMatchObject({ removed: false });
    await forgetToken(CLOUD, "acme", { keychain: keychain.backend });
    expect(keychain.items.size).toBe(0);
    expect(await savedProfile(CLOUD)).toBeUndefined();
    expect(await activeApiUrl()).toBeUndefined();
  });

  test("profile use changes the default; profile team sets its default team", async () => {
    const keychain = memoryKeychain();
    await saveTeam(LOCAL, "community", team("community"), { keychain: keychain.backend });
    const second = await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend });
    expect(second).toMatchObject({ profile: "dash.sproutboat.com", activeProfile: "default", activeApiUrl: LOCAL });
    expect(await useProfile("nope")).toBe(false);
    expect(await useProfile("dash.sproutboat.com")).toBe(true);
    expect(await activeApiUrl()).toBe(CLOUD);
    expect(await setDefaultTeam("default", "community")).toBe("ok");
    expect(await setDefaultTeam("default", "nope")).toBe("no-team");
    expect(await setDefaultTeam("nope", "acme")).toBe("no-profile");
    selectProfile(undefined);
    expect(await savedProfileName(LOCAL)).toBe("default");
  });

  test("selected profile routes saves and lookups; two profiles keep separate keys", async () => {
    const keychain = memoryKeychain();
    await saveTeam(CLOUD, "acme", team("acme", "personal"), { keychain: keychain.backend });
    selectProfile("work");
    await saveTeam(CLOUD, "side", team("side", "work-key"), { keychain: keychain.backend });
    expect(await savedToken(CLOUD, "side", { keychain: keychain.backend })).toBe("work-key");
    selectProfile("default");
    expect(await savedToken(CLOUD, "acme", { keychain: keychain.backend })).toBe("personal");
    selectProfile(undefined);
    expect(await savedProfileName(CLOUD)).toBe("default");
  });

  test("saveToken keeps a teamless key for the endpoint", async () => {
    const keychain = memoryKeychain();
    await saveToken(CLOUD, "teamless", "cloud", { keychain: keychain.backend });
    expect(keychain.items.get("dash.sproutboat.com")).toBe("teamless");
    expect(await savedToken(CLOUD, undefined, { keychain: keychain.backend })).toBe("teamless");
    await forgetToken(CLOUD, undefined, { keychain: keychain.backend });
    expect(keychain.items.size).toBe(0);
  });

  test("names made from hosts are unique", () => {
    expect(profileNameForUrl("http://localhost:8787", new Set())).toBe("localhost-8787");
    expect(profileNameForUrl("http://localhost:8787", new Set(["localhost-8787"]))).toBe("localhost-8787-2");
  });
});

describe("reading unmigrated files", () => {
  const v1File = (activeApiUrl: string | undefined) =>
    JSON.stringify({
      version: 1,
      activeApiUrl,
      profiles: {
        [LOCAL]: { token: "community-token" },
        [CLOUD]: {
          token: "cloud-token",
          kind: "cloud",
          team: "acme",
          teams: {
            acme: {
              token: "cloud-token",
              id: "o1",
              name: "Acme",
              role: "owner",
              keyId: "k1",
              keyName: "CLI on testbox",
            },
          },
        },
      },
    });

  test("an old credentials.json still answers metadata and tokens without being rewritten", async () => {
    const original = v1File(LOCAL);
    await writeFile(join(directory, "credentials.json"), original);
    expect(await activeProfileName()).toBe("default");
    expect(await activeApiUrl()).toBe(LOCAL);
    expect((await savedProfile(LOCAL))?.teams).toEqual({});
    expect((await savedProfile(CLOUD))?.teams.acme?.name).toBe("Acme");
    expect(await savedToken(LOCAL)).toBe("community-token");
    expect(await savedToken(CLOUD, "acme")).toBe("cloud-token");
    expect(await readFile(join(directory, "credentials.json"), "utf8")).toBe(original);
    expect(await readdir(directory)).toEqual(["credentials.json"]);
    expect((await listProfiles()).map((entry) => entry.name)).toEqual(["default", "dash.sproutboat.com"]);
  });

  test("profile use on an unmoved old file moves every key first, unchecked, and never loses one", async () => {
    await writeFile(join(directory, "credentials.json"), v1File(LOCAL));
    const keychain = memoryKeychain();
    expect(await useProfile("dash.sproutboat.com", { keychain: keychain.backend })).toBe(true);
    expect(await readdir(directory)).toEqual(["logins.json"]);
    expect(await activeApiUrl()).toBe(CLOUD);
    expect(keychain.items).toEqual(
      new Map([
        ["localhost:8787", "community-token"],
        ["dash.sproutboat.com/acme", "cloud-token"],
      ]),
    );
    const stored = JSON.parse(await readFile(join(directory, "logins.json"), "utf8"));
    expect(stored.profiles["dash.sproutboat.com"].teams.acme).toMatchObject({ store: "keychain", unchecked: true });
    expect(stored.profiles.default).toMatchObject({ store: "keychain", unchecked: true });
    expect(JSON.stringify(stored)).not.toContain("token");
    expect(await savedToken(CLOUD, "acme", { keychain: keychain.backend })).toBe("cloud-token");
    expect((await savedProfile(CLOUD))?.teams.acme).toMatchObject({ store: "keychain", unchecked: true });
  });

  test("while unmoved, a team says which old file holds its key; markChecked clears the unchecked mark later", async () => {
    await writeFile(join(directory, "credentials.json"), v1File(LOCAL));
    expect((await savedProfile(CLOUD))?.teams.acme?.oldFile).toBe(join(directory, "credentials.json"));
    const keychain = memoryKeychain();
    await setDefaultTeam("dash.sproutboat.com", "acme", { keychain: keychain.backend });
    expect((await savedProfile(CLOUD))?.teams.acme?.oldFile).toBeUndefined();
    await markChecked(CLOUD, ["acme"]);
    expect((await savedProfile(CLOUD))?.teams.acme?.unchecked).toBeUndefined();
    await markChecked(LOCAL);
    expect((await savedProfile(LOCAL))?.unchecked).toBeUndefined();
  });

  test("migration reads every key once and writes the one metadata file with keychain items", async () => {
    await writeFile(join(directory, "credentials.json"), v1File(LOCAL));
    const state = await readMigrationState();
    expect(state?.profiles.map((entry) => entry.name)).toEqual(["default", "dash.sproutboat.com"]);
    const keychain = memoryKeychain();
    const kept = {
      ...state!,
      profiles: state!.profiles.map((profile) =>
        profile.name === "dash.sproutboat.com"
          ? { ...profile, teams: profile.teams.map((entry) => ({ ...entry, token: "moved" })) }
          : { ...profile },
      ),
    };
    const result = await applyMigration(kept, { keychain: keychain.backend });
    expect(result.fallback).toBe(false);
    expect(keychain.items.get("dash.sproutboat.com/acme")).toBe("moved");
    expect(await readdir(directory)).toEqual(["logins.json"]);
    expect(await readMigrationState()).toBeUndefined();
    expect(await savedToken("https://dash.sproutboat.com", "acme", { keychain: keychain.backend })).toBe("moved");
  });

  test("the pre-release version 2 credentials file is read as legacy", async () => {
    await writeFile(
      join(directory, "credentials.json"),
      JSON.stringify({
        version: 2,
        activeProfile: "work",
        profiles: { work: { apiUrl: CLOUD, token: "work-token", kind: "cloud", teams: {} } },
      }),
    );
    expect(await activeApiUrl()).toBe(CLOUD);
    expect(await savedToken(CLOUD)).toBe("work-token");
  });
});
