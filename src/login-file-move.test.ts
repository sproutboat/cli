/**
 * The login store lives in logins.json. credentials.json and profiles.json belong to older CLIs: they are read once
 * to migrate, and never written, never deleted after logins.json exists. The fixtures are shaped like what v0.77.1 writes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLoginStore, type CloudIo } from "./cloud";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import {
  forgetToken,
  listProfiles,
  saveTeam,
  savedToken,
  setDefaultTeam,
  useProfile,
  type TeamInput,
} from "./credentials";
import type { Keychain } from "./keychain";

const MAIN = join(import.meta.dir, "main.ts");
const SIDE_KEY = "sbk_side_refused_0123456789";
const roots: string[] = [];
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function scratch(): Promise<{ configDir: string; folder: string; project: string }> {
  const root = await mkdtemp(join(tmpdir(), "sb-file-move-"));
  roots.push(root);
  const configDir = join(root, "config");
  const folder = join(configDir, "sproutboat");
  const project = join(root, "site");
  await mkdir(folder, { recursive: true });
  await mkdir(project, { recursive: true });
  return { configDir, folder, project };
}

function memoryKeychain() {
  const items = new Map<string, string>();
  const backend: Keychain = {
    async get(name) {
      return items.get(name) ?? null;
    },
    async set(name, value) {
      items.set(name, value);
    },
    async delete(name) {
      items.delete(name);
    },
  };
  return { items, backend };
}

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  const io: CloudIo = {
    log: (line) => void out.push(line),
    warn: (line) => void err.push(line),
    interactive: false,
    openUrl: () => false,
    sleep: async () => {},
    choose: async (_question, choices) => choices[0]!,
    color: false,
  };
  return { io, out, err };
}

const team = (slug: string, token = `sbk_${slug}`): TeamInput => ({
  token,
  id: `org_${slug}`,
  name: slug,
  role: "developer",
  keyId: `key_${slug}`,
  keyName: "CLI on testbox",
});

/** What v0.77.1 writes to credentials.json: version 1, a token per endpoint and per team. */
function oldCredentials(apiUrl: string): string {
  const entry = (slug: string, token: string) => ({
    token,
    id: `org_${slug}`,
    name: slug,
    role: "developer",
    keyId: `key_${slug}7f2a`,
    keyName: "CLI on testbox",
  });
  return `${JSON.stringify(
    {
      version: 1,
      activeApiUrl: apiUrl,
      profiles: {
        [apiUrl]: {
          token: FAKE_KEY,
          kind: "cloud",
          team: "acme",
          teams: { acme: entry("acme", FAKE_KEY), side: entry("side", SIDE_KEY) },
        },
      },
    },
    null,
    2,
  )}\n`;
}

/** What v0.77.1 writes to profiles.json beside it: version 1, names only. */
function oldNames(apiUrl: string): string {
  return `${JSON.stringify({ version: 1, activeProfile: "default", profiles: { default: { endpoint: apiUrl } } }, null, 2)}\n`;
}

/** What a build from main wrote to profiles.json: version 2, with the plain-file key of a team called beta. */
function mainBuildStore(apiUrl: string, slug = "beta", token = "sbk_beta_plain"): string {
  return `${JSON.stringify(
    {
      version: 2,
      activeProfile: "default",
      profiles: {
        default: {
          endpoint: apiUrl,
          kind: "cloud",
          team: slug,
          store: "file",
          teams: {
            [slug]: {
              id: `org_${slug}`,
              name: slug,
              role: "developer",
              keyId: `key_${slug}`,
              keyName: "CLI on testbox",
              store: "file",
              token,
            },
          },
        },
      },
    },
    null,
    2,
  )}\n`;
}

async function withConfig<T>(configDir: string, run: () => Promise<T>): Promise<T> {
  const previous = { dir: process.env.SPROUTBOAT_CONFIG_DIR, insecure: process.env.SPROUTBOAT_INSECURE_STORAGE };
  process.env.SPROUTBOAT_CONFIG_DIR = configDir;
  process.env.SPROUTBOAT_INSECURE_STORAGE = "1";
  try {
    return await run();
  } finally {
    if (previous.dir === undefined) delete process.env.SPROUTBOAT_CONFIG_DIR;
    else process.env.SPROUTBOAT_CONFIG_DIR = previous.dir;
    if (previous.insecure === undefined) delete process.env.SPROUTBOAT_INSECURE_STORAGE;
    else process.env.SPROUTBOAT_INSECURE_STORAGE = previous.insecure;
  }
}

async function cli(configDir: string, project: string, args: string[], extra: Record<string, string> = {}) {
  const env = { ...process.env };
  for (const name of [
    "SPROUTBOAT_API_URL",
    "SPROUTBOAT_API_TOKEN",
    "SPROUTBOAT_TOKEN",
    "SPROUTBOAT_PROFILE",
    "SPROUTBOAT_ACCOUNT",
    "SPROUTBOAT_AUTH_USE_KEYRING",
    "DBUS_SESSION_BUS_ADDRESS",
  ])
    delete env[name];
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: project,
    env: {
      ...env,
      SPROUTBOAT_CONFIG_DIR: configDir,
      SPROUTBOAT_INSECURE_STORAGE: "1",
      SPROUTBOAT_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
      CI: "",
      ...extra,
    },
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

const exists = (path: string) => Bun.file(path).exists();

describe("migration into logins.json", () => {
  test("a fresh machine: nothing to move, and the first login writes logins.json only", async () => {
    const { configDir, folder } = await scratch();
    await withConfig(configDir, async () => {
      expect(await listProfiles()).toEqual([]);
      const { io, out, err } = captureIo();
      expect(await ensureLoginStore(io)).toEqual({ migrated: false, fallback: false });
      expect([out, err]).toEqual([[], []]);
      await saveTeam("https://dash.test", "acme", team("acme"));
    });
    expect(await readdir(folder)).toEqual(["logins.json"]);
  });

  test("the old pair only (v0.77.1 files): keys are checked, moved, and both old files are deleted", async () => {
    const cloud = startFakeCloud();
    const { configDir, folder } = await scratch();
    try {
      await writeFile(join(folder, "credentials.json"), oldCredentials(cloud.url));
      await writeFile(join(folder, "profiles.json"), oldNames(cloud.url));
      const keychain = memoryKeychain();
      const { io, err } = captureIo();
      await withConfig(configDir, async () => {
        delete process.env.SPROUTBOAT_INSECURE_STORAGE;
        expect(await ensureLoginStore(io, { keychain: keychain.backend })).toMatchObject({ migrated: true });
        expect((await listProfiles()).map((entry) => Object.keys(entry.profile.teams))).toEqual([["acme"]]);
      });
      expect(err).toContain("✗ side             key refused by the server, dropped");
      expect(await readdir(folder)).toEqual(["logins.json"]);
      expect([...keychain.items.values()]).toEqual([FAKE_KEY]);
    } finally {
      cloud.stop();
    }
  });

  test("a version 2 profiles.json from a main build only: moved once with no network, then deleted", async () => {
    const { configDir, folder } = await scratch();
    await writeFile(join(folder, "profiles.json"), mainBuildStore("https://dash.test"));
    await withConfig(configDir, async () => {
      const { io, out, err } = captureIo();
      expect(await ensureLoginStore(io)).toEqual({ migrated: false, fallback: false });
      expect([out, err]).toEqual([[], []]);
      expect(await savedToken("https://dash.test", "beta")).toBe("sbk_beta_plain");
    });
    expect(await readdir(folder)).toEqual(["logins.json"]);
    const moved = JSON.parse(await readFile(join(folder, "logins.json"), "utf8"));
    expect(moved.profiles.default.teams.beta).toMatchObject({ store: "file", token: "sbk_beta_plain" });
    expect(moved.activeProfile).toBe("default");
  });

  test("a read-only command moves the version 2 file too (whoami with no Cloud call needed for the move)", async () => {
    const { configDir, folder, project } = await scratch();
    await writeFile(join(folder, "profiles.json"), mainBuildStore("http://127.0.0.1:1"));
    const run = await cli(configDir, project, ["profile", "list"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("default");
    expect(await readdir(folder)).toEqual(["logins.json"]);
  });

  test("both: the version 2 login is kept as it is and the old keys are added to it", async () => {
    const cloud = startFakeCloud();
    const { configDir, folder } = await scratch();
    try {
      await writeFile(join(folder, "credentials.json"), oldCredentials(cloud.url));
      await writeFile(join(folder, "profiles.json"), mainBuildStore(cloud.url));
      await withConfig(configDir, async () => {
        const { io } = captureIo();
        expect(await ensureLoginStore(io)).toMatchObject({ migrated: true });
      });
      expect(await readdir(folder)).toEqual(["logins.json"]);
      const store = JSON.parse(await readFile(join(folder, "logins.json"), "utf8"));
      expect(Object.keys(store.profiles.default.teams).sort()).toEqual(["acme", "beta"]);
      expect(store.profiles.default.teams.beta).toMatchObject({ store: "file", token: "sbk_beta_plain" });
      expect(store.profiles.default.teams.acme).toMatchObject({ store: "file", token: FAKE_KEY });
      expect(store.profiles.default.team).toBe("beta");
    } finally {
      cloud.stop();
    }
  });

  test("the Cloud is unreachable: the old files stay byte for byte, nothing is written, and writers stop", async () => {
    const { configDir, folder, project } = await scratch();
    const credentials = oldCredentials("http://127.0.0.1:1");
    const names = oldNames("http://127.0.0.1:1");
    await writeFile(join(folder, "credentials.json"), credentials);
    await writeFile(join(folder, "profiles.json"), names);
    const whoami = await cli(configDir, project, ["whoami"]);
    expect(whoami.code).toBe(1);
    expect(whoami.stderr).toContain("they stay where they are for now and move on the next run");
    for (const args of [["profile", "use", "default"], ["profile", "team", "acme"], ["logout"]]) {
      const run = await cli(configDir, project, args);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("the logins saved by an older CLI have not moved yet");
    }
    expect((await readdir(folder)).sort()).toEqual(["credentials.json", "profiles.json"]);
    expect(await readFile(join(folder, "credentials.json"), "utf8")).toBe(credentials);
    expect(await readFile(join(folder, "profiles.json"), "utf8")).toBe(names);
  });

  test("files that are not a known old format are left alone, and a login still works beside them", async () => {
    const { configDir, folder } = await scratch();
    const files = {
      "credentials.json": "not json at all",
      "profiles.json": JSON.stringify({ version: 3, profiles: {} }),
    };
    for (const [name, text] of Object.entries(files)) await writeFile(join(folder, name), text);
    await withConfig(configDir, async () => {
      expect(await listProfiles()).toEqual([]);
      const { io, out, err } = captureIo();
      expect(await ensureLoginStore(io)).toEqual({ migrated: false, fallback: false });
      expect([out, err]).toEqual([[], []]);
      await saveTeam("https://dash.test", "acme", team("acme"));
    });
    for (const [name, text] of Object.entries(files)) expect(await readFile(join(folder, name), "utf8")).toBe(text);
    expect(await exists(join(folder, "logins.json"))).toBe(true);
  });

  test("a logins.json that does not parse is an error, and is never replaced", async () => {
    const { configDir, folder } = await scratch();
    await writeFile(join(folder, "logins.json"), "{ not json");
    await withConfig(configDir, async () => {
      await expect(listProfiles()).rejects.toThrow("could not read local Sproutboat logins");
      await expect(saveTeam("https://dash.test", "acme", team("acme"))).rejects.toThrow();
    });
    expect(await readFile(join(folder, "logins.json"), "utf8")).toBe("{ not json");
  });
});

describe("an older CLI that logs in after the migration", () => {
  async function migrated() {
    const { configDir, folder, project } = await scratch();
    await withConfig(configDir, async () => {
      await saveTeam("https://dash.test", "acme", team("acme"));
      await saveTeam("https://dash.test", "beta", team("beta"));
    });
    // What v0.77.1 writes when it logs in by itself afterwards: its own pair, with its own key.
    const credentials = oldCredentials("https://dash.test");
    const names = oldNames("https://dash.test");
    await writeFile(join(folder, "credentials.json"), credentials);
    await writeFile(join(folder, "profiles.json"), names);
    const logins = await readFile(join(folder, "logins.json"), "utf8");
    return { configDir, folder, project, credentials, names, logins };
  }

  test("the reappearing files are ignored: no check, no print, no deletion, and every write path leaves them alone", async () => {
    const { configDir, folder, credentials, names, logins } = await migrated();
    await withConfig(configDir, async () => {
      const { io, out, err } = captureIo();
      expect(await ensureLoginStore(io)).toEqual({ migrated: false, fallback: false });
      expect([out, err]).toEqual([[], []]);
      expect((await listProfiles())[0]!.profile.teams.acme).toBeDefined();
      expect(await savedToken("https://dash.test", "acme")).toBe("sbk_acme");
      await saveTeam("https://dash.test", "gamma", team("gamma"));
      expect(await setDefaultTeam("default", "acme")).toBe("ok");
      expect(await useProfile("default")).toBe(true);
      await forgetToken("https://dash.test", "gamma");
      await forgetToken("https://dash.test", "beta");
    });
    expect(await readFile(join(folder, "credentials.json"), "utf8")).toBe(credentials);
    expect(await readFile(join(folder, "profiles.json"), "utf8")).toBe(names);
    expect(await readFile(join(folder, "logins.json"), "utf8")).not.toBe(logins);
    expect(Object.keys(JSON.parse(await readFile(join(folder, "logins.json"), "utf8")).profiles.default.teams)).toEqual(
      ["acme"],
    );
  });

  test("login --token, logout, profile use and profile team in the real CLI never touch the old pair", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, folder, project } = await scratch();
      const credentials = oldCredentials(cloud.url);
      const names = oldNames(cloud.url);
      const first = await cli(configDir, project, ["login", "--api-url", cloud.url, "--token", FAKE_KEY]);
      expect(first.code).toBe(0);
      expect(await readdir(folder)).toEqual(["logins.json"]);
      await writeFile(join(folder, "credentials.json"), credentials);
      await writeFile(join(folder, "profiles.json"), names);
      const env = { SPROUTBOAT_API_URL: cloud.url };
      const runs = [
        ["whoami"],
        ["login", "--api-url", cloud.url, "--token", FAKE_KEY],
        ["profile", "list"],
        ["profile", "team", "acme"],
        ["profile", "use", "default"],
        ["logout"],
      ];
      for (const args of runs) {
        const run = await cli(configDir, project, args, env);
        expect([args.join(" "), run.code, run.stderr]).toEqual([
          args.join(" "),
          0,
          expect.not.stringContaining("older"),
        ]);
        expect(await readFile(join(folder, "credentials.json"), "utf8")).toBe(credentials);
        expect(await readFile(join(folder, "profiles.json"), "utf8")).toBe(names);
      }
      // Logged out of logins.json: the old pair holds a key, and this CLI still does not look at it.
      const after = await cli(configDir, project, ["whoami"], env);
      expect([after.code, after.stderr]).toEqual([1, "✗ not logged in\n  next: sproutboat login\n"]);
      expect(await readFile(join(folder, "credentials.json"), "utf8")).toBe(credentials);
      expect(await readFile(join(folder, "profiles.json"), "utf8")).toBe(names);
    } finally {
      cloud.stop();
    }
  });
});
