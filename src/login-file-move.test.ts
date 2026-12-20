/**
 * The login store lives in logins.json. credentials.json and profiles.json belong to older CLIs: they are read once
 * to migrate, and never written, never deleted after logins.json exists. The fixtures are shaped like what v0.77.1 writes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLoginStore, KeyRefusedError, resolveSession, type CloudIo } from "./cloud";
import { refusedKey } from "./failure";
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

  test("the only Cloud is unreachable: keys move unchecked, nothing is lost, and no command stops", async () => {
    const { configDir, folder, project } = await scratch();
    await writeFile(join(folder, "credentials.json"), oldCredentials("http://127.0.0.1:1"));
    await writeFile(join(folder, "profiles.json"), oldNames("http://127.0.0.1:1"));
    const whoami = await cli(configDir, project, ["whoami"]);
    expect(whoami.code).toBe(1);
    expect(whoami.stdout).toContain("✓ acme             key saved in plain file, not checked yet\n");
    expect(whoami.stdout).toContain("✓ side             key saved in plain file, not checked yet\n");
    expect(whoami.stderr.split("did not answer").length - 1).toBe(1);
    expect(whoami.stderr).toContain(
      "! 127.0.0.1:1 did not answer: its keys are checked the first time they are used\n",
    );
    expect(await readdir(folder)).toEqual(["logins.json"]);
    const moved = JSON.parse(await readFile(join(folder, "logins.json"), "utf8"));
    expect(moved.profiles.default.teams.acme).toMatchObject({ token: FAKE_KEY, unchecked: true });
    expect(moved.profiles.default.teams.side).toMatchObject({ token: SIDE_KEY, unchecked: true });
    for (const args of [["profile", "use", "default"], ["profile", "team", "side"], ["logout"]]) {
      const run = await cli(configDir, project, args);
      expect([args.join(" "), run.code]).toEqual([args.join(" "), 0]);
      expect(run.stderr).not.toContain("have not moved yet");
    }
    const after = JSON.parse(await readFile(join(folder, "logins.json"), "utf8"));
    expect(Object.keys(after.profiles.default.teams)).toEqual(["acme"]);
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

describe("one live endpoint and one that no longer answers (an old dev endpoint beside the real one)", () => {
  const SIDE_OK = "sbk_side_live_0123456789";
  const DEAD = "http://127.0.0.1:1";
  const DEV_KEY = "sbk_dev_unreachable_0123456789";

  /** What v0.77.1 leaves after logins to two teams on the real Cloud and one to a local dev Cloud that is gone now. */
  function twoEndpoints(live: string) {
    const entry = (slug: string, token: string) => ({
      token,
      id: `org_${slug}`,
      name: slug,
      role: "developer",
      keyId: `key_${slug}7f2a`,
      keyName: "CLI on testbox",
    });
    const credentials = {
      version: 1,
      activeApiUrl: live,
      profiles: {
        [live]: {
          token: FAKE_KEY,
          kind: "cloud",
          team: "acme",
          teams: { acme: entry("acme", FAKE_KEY), side: entry("side", SIDE_OK) },
        },
        [DEAD]: { token: DEV_KEY, kind: "cloud", team: "dev", teams: { dev: entry("dev", DEV_KEY) } },
      },
    };
    const names = {
      version: 1,
      activeProfile: "default",
      profiles: { default: { endpoint: live }, dev: { endpoint: DEAD } },
    };
    return { credentials: `${JSON.stringify(credentials, null, 2)}\n`, names: `${JSON.stringify(names, null, 2)}\n` };
  }

  test("the live keys move checked, the dead one moves unchecked, and whoami, profile and logout all work", async () => {
    const cloud = startFakeCloud({ keys: { [SIDE_OK]: { slug: "side", name: "side" } } });
    try {
      const { configDir, folder, project } = await scratch();
      const old = twoEndpoints(cloud.url);
      await writeFile(join(folder, "credentials.json"), old.credentials);
      await writeFile(join(folder, "profiles.json"), old.names);
      const logins = join(folder, "logins.json");

      const first = await cli(configDir, project, ["whoami"]);
      expect([first.code, first.stdout]).toEqual([0, expect.stringContaining("✓ acme")]);
      expect(first.stdout).toContain("✓ side");
      expect(first.stdout).toContain("✓ acme             key saved in plain file");
      expect(first.stdout).toContain("✓ dev              key saved in plain file, not checked yet\n");
      expect(first.stderr.split("did not answer").length - 1).toBe(1);
      expect(first.stderr).toContain(
        "! 127.0.0.1:1 did not answer: its keys are checked the first time they are used\n",
      );
      expect(first.stderr).not.toContain(new URL(cloud.url).host);
      expect(first.stdout).toContain(`  store     plain file at ${logins}\n`);
      expect(await readdir(folder)).toEqual(["logins.json"]);
      const moved = JSON.parse(await readFile(logins, "utf8"));
      expect(moved.activeProfile).toBe("default");
      expect(moved.profiles.default.teams.acme).toMatchObject({ store: "file", token: FAKE_KEY });
      expect(moved.profiles.default.teams.acme.unchecked).toBeUndefined();
      expect(moved.profiles.default.teams.side).toMatchObject({ store: "file", token: SIDE_OK });
      expect(moved.profiles.dev).toMatchObject({ endpoint: DEAD, team: "dev" });
      expect(moved.profiles.dev.teams.dev).toMatchObject({ store: "file", token: DEV_KEY, unchecked: true });

      // An older CLI logs in again later and writes its own pair: this CLI neither reads nor touches it.
      await writeFile(join(folder, "credentials.json"), old.credentials);
      await writeFile(join(folder, "profiles.json"), old.names);
      const before = await readFile(logins, "utf8");

      const runs: [string[], number][] = [
        [["whoami"], 0],
        [["profile", "list"], 0],
        [["profile", "team", "side"], 0],
        [["profile", "use", "default"], 0],
        [["--profile", "dev", "whoami"], 1],
      ];
      for (const [args, code] of runs) {
        const run = await cli(configDir, project, args);
        expect([args.join(" "), run.code]).toEqual([args.join(" "), code]);
        expect(run.stdout + run.stderr).not.toContain("have not moved yet");
        expect(run.stdout + run.stderr).not.toContain("moving saved logins");
        if (args[0] !== "--profile") expect(run.stderr).not.toContain("127.0.0.1:1");
      }
      const listed = await cli(configDir, project, ["profile", "list"]);
      expect(listed.stdout).toMatch(/ dev +127\.0\.0\.1:1 +dev +file, not checked yet\n/);
      const deadWhoami = await cli(configDir, project, ["--profile", "dev", "whoami"]);
      expect(deadWhoami.stderr).toContain("could not check the key: the Cloud was unreachable");
      expect(deadWhoami.stdout).toContain(`  store     plain file at ${logins}, not checked yet\n`);
      expect(JSON.parse(await readFile(logins, "utf8")).profiles).toEqual({
        ...JSON.parse(before).profiles,
        default: { ...JSON.parse(before).profiles.default, team: "side" },
      });

      const out = await cli(configDir, project, ["logout"]);
      expect([out.code, out.stderr]).toEqual([0, ""]);
      expect(out.stdout).toContain("✓ revoked");
      expect(out.stdout).toContain("✓ logged out       side");
      const dropDead = await cli(configDir, project, ["--profile", "dev", "logout"]);
      expect(dropDead.code).toBe(0);
      expect(dropDead.stderr).toContain("! could not reach 127.0.0.1:1, so the key may still work");
      expect(dropDead.stderr).toContain("  next: delete it under Settings, API keys on 127.0.0.1:1");
      expect(dropDead.stdout).toContain("✓ logged out       dev");
      const after = JSON.parse(await readFile(logins, "utf8"));
      expect(Object.keys(after.profiles)).toEqual(["default"]);
      expect(Object.keys(after.profiles.default.teams)).toEqual(["acme"]);
      expect(await readFile(join(folder, "credentials.json"), "utf8")).toBe(old.credentials);
      expect(await readFile(join(folder, "profiles.json"), "utf8")).toBe(old.names);
    } finally {
      cloud.stop();
    }
  });

  test("a dead profile saved with no team and no kind moves unchecked and is dropped with --profile logout", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, folder, project } = await scratch();
      const credentials = {
        version: 1,
        activeApiUrl: cloud.url,
        profiles: {
          [cloud.url]: { token: FAKE_KEY, kind: "cloud", team: "acme", teams: { acme: { token: FAKE_KEY } } },
          [DEAD]: { token: DEV_KEY },
        },
      };
      const names = {
        version: 1,
        activeProfile: "default",
        profiles: { default: { endpoint: cloud.url }, dev: { endpoint: DEAD } },
      };
      await writeFile(join(folder, "credentials.json"), JSON.stringify(credentials));
      await writeFile(join(folder, "profiles.json"), JSON.stringify(names));
      const first = await cli(configDir, project, ["whoami"]);
      expect(first.code).toBe(0);
      expect(first.stdout).toContain("✓ dev              key saved in plain file, not checked yet\n");
      const moved = JSON.parse(await readFile(join(folder, "logins.json"), "utf8"));
      expect(moved.profiles.dev).toMatchObject({ endpoint: DEAD, store: "file", token: DEV_KEY, unchecked: true });
      const listed = await cli(configDir, project, ["profile", "list"]);
      expect(listed.stdout).toMatch(/ dev +127\.0\.0\.1:1 +- +file, not checked yet\n/);
      const drop = await cli(configDir, project, ["--profile", "dev", "logout"]);
      expect([drop.code, drop.stdout]).toEqual([0, expect.stringContaining(`forgot the credential for ${DEAD}`)]);
      expect(Object.keys(JSON.parse(await readFile(join(folder, "logins.json"), "utf8")).profiles)).toEqual([
        "default",
      ]);
    } finally {
      cloud.stop();
    }
  });

  test("logout before anything moved: the live team logs out against the Cloud, and nothing is lost", async () => {
    const cloud = startFakeCloud({ keys: { [SIDE_OK]: { slug: "side", name: "side" } } });
    try {
      const { configDir, folder, project } = await scratch();
      const old = twoEndpoints(cloud.url);
      await writeFile(join(folder, "credentials.json"), old.credentials);
      await writeFile(join(folder, "profiles.json"), old.names);
      const out = await cli(configDir, project, ["logout"]);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain("✓ logged out       acme");
      expect(out.stdout + out.stderr).not.toContain("have not moved yet");
      expect(cloud.revoked).toBe(true);
      const after = JSON.parse(await readFile(join(folder, "logins.json"), "utf8"));
      expect(Object.keys(after.profiles.default.teams)).toEqual(["side"]);
      expect(after.profiles.dev.teams.dev).toMatchObject({ token: DEV_KEY, unchecked: true });
      expect(await readdir(folder)).toEqual(["logins.json"]);
    } finally {
      cloud.stop();
    }
  });
});

describe("a key moved unchecked is checked the first time it is used", () => {
  function uncheckedStore(apiUrl: string, token: string, extra: Record<string, string> = {}) {
    const team = (slug: string, key: string) => ({
      id: `org_${slug}`,
      name: slug,
      role: "developer",
      keyId: `key_${slug}`,
      keyName: "CLI on testbox",
      store: "file",
      unchecked: true,
      token: key,
    });
    const teams = Object.fromEntries(
      [["acme", token], ...Object.entries(extra)].map(([slug, key]) => [slug, team(slug!, key!)]),
    );
    return JSON.stringify({
      version: 2,
      activeProfile: "default",
      profiles: { default: { endpoint: apiUrl, kind: "cloud", team: "acme", store: "file", teams } },
    });
  }

  test("a command that answers clears the mark; a refusal stops with the refused-key failure and keeps the key", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, folder } = await scratch();
      const logins = join(folder, "logins.json");
      await withConfig(configDir, async () => {
        const { io } = captureIo();
        const login = async () => {
          throw new Error("no login expected");
        };
        await writeFile(logins, uncheckedStore(cloud.url, "sbk_refused_key"));
        const refused = await resolveSession({ apiUrl: cloud.url, io, login, env: {} }).catch((error) => error);
        expect(refused).toBeInstanceOf(KeyRefusedError);
        expect(refused.failure).toEqual(refusedKey("acme", new URL(cloud.url).host));
        expect(JSON.parse(await readFile(logins, "utf8")).profiles.default.teams.acme).toMatchObject({
          unchecked: true,
          token: "sbk_refused_key",
        });
        await writeFile(logins, uncheckedStore(cloud.url, FAKE_KEY));
        const session = await resolveSession({ apiUrl: cloud.url, io, login, env: {} });
        expect(session).toMatchObject({ slug: "acme", token: FAKE_KEY });
        expect(JSON.parse(await readFile(logins, "utf8")).profiles.default.teams.acme.unchecked).toBeUndefined();
      });
    } finally {
      cloud.stop();
    }
  });

  test('whoami checks them: every team that answers loses "not checked yet", in one write', async () => {
    const cloud = startFakeCloud({ keys: { sbk_side_ok: { slug: "side", name: "side" } } });
    try {
      const { configDir, folder, project } = await scratch();
      const logins = join(folder, "logins.json");
      await writeFile(logins, uncheckedStore(cloud.url, FAKE_KEY, { side: "sbk_side_ok", gone: "sbk_gone" }));
      const run = await cli(configDir, project, ["whoami"], { SPROUTBOAT_API_URL: cloud.url });
      expect(run.code).toBe(1);
      expect(run.stdout).toContain(`  store     acme  plain file at ${logins}\n`);
      expect(run.stdout).toContain(`            side  plain file at ${logins}\n`);
      expect(run.stdout).toContain(`            gone  plain file at ${logins}, not checked yet\n`);
      const teams = JSON.parse(await readFile(logins, "utf8")).profiles.default.teams;
      expect([teams.acme.unchecked, teams.side.unchecked, teams.gone.unchecked]).toEqual([undefined, undefined, true]);
    } finally {
      cloud.stop();
    }
  });
});
