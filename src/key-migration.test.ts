import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLoginStore, loginAndStore, type CloudIo } from "./cloud";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import { keychainLabel, type Keychain } from "./keychain";

const MAIN = join(import.meta.dir, "main.ts");
const SIDE_KEY = "sbk_side_refused_0123456789";
const roots: string[] = [];
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function scratch(): Promise<{ configDir: string; project: string }> {
  const root = await mkdtemp(join(tmpdir(), "sb-migrate-"));
  roots.push(root);
  const configDir = join(root, "config");
  const project = join(root, "site");
  await mkdir(join(configDir, "sproutboat"), { recursive: true });
  await mkdir(project, { recursive: true });
  return { configDir, project };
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

function legacyLogin(apiUrl: string, defaultTeam = "acme"): string {
  const team = (slug: string, token: string) => ({
    token,
    id: `org_${slug}`,
    name: slug === "side" ? "Side Project" : "Acme Inc",
    role: "developer",
    keyId: `key_${slug}7f2a`,
    keyName: "CLI on testbox",
  });
  return JSON.stringify({
    version: 1,
    activeApiUrl: apiUrl,
    profiles: {
      [apiUrl]: {
        token: defaultTeam === "acme" ? FAKE_KEY : SIDE_KEY,
        kind: "cloud",
        team: defaultTeam,
        teams: { acme: team("acme", FAKE_KEY), side: team("side", SIDE_KEY) },
      },
    },
  });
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

function cliEnv(configDir: string, extra: Record<string, string> = {}) {
  const env = { ...process.env };
  for (const name of [
    "SPROUTBOAT_API_URL",
    "SPROUTBOAT_API_TOKEN",
    "SPROUTBOAT_TOKEN",
    "SPROUTBOAT_PROFILE",
    "SPROUTBOAT_ACCOUNT",
    "SPROUTBOAT_INSECURE_STORAGE",
    // Without a session bus the Linux secret service is unreachable, so the CLI falls back to the plain file at once.
    "DBUS_SESSION_BUS_ADDRESS",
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

async function cli(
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

describe("moving saved logins from the old two files", () => {
  test("checks every key, drops the refused one, moves the rest to the keychain and deletes the old files", async () => {
    const cloud = startFakeCloud();
    const { configDir } = await scratch();
    const credentials = join(configDir, "sproutboat", "credentials.json");
    const profiles = join(configDir, "sproutboat", "logins.json");
    await writeFile(credentials, legacyLogin(cloud.url));
    const previous = process.env.SPROUTBOAT_CONFIG_DIR;
    process.env.SPROUTBOAT_CONFIG_DIR = configDir;
    delete process.env.SPROUTBOAT_INSECURE_STORAGE;
    const keychain = memoryKeychain();
    const { io, out, err } = captureIo();
    try {
      await ensureLoginStore(io, { keychain: keychain.backend });
    } finally {
      if (previous === undefined) delete process.env.SPROUTBOAT_CONFIG_DIR;
      else process.env.SPROUTBOAT_CONFIG_DIR = previous;
      cloud.stop();
    }
    expect(out).toEqual([
      `… moving saved logins into the ${keychainLabel()} (one time)`,
      "✓ acme             key moved",
      "✓ cleaned          keys removed from credentials.json and profiles.json",
    ]);
    expect(err).toEqual([
      "✗ side             key refused by the server, dropped",
      "  next: sproutboat login --account side",
      "! sproutboat versions older than this one no longer see this login",
    ]);
    const item = `${new URL(cloud.url).host}/acme`;
    expect([...keychain.items.entries()]).toEqual([[item, FAKE_KEY]]);
    await expect(readFile(credentials, "utf8")).rejects.toThrow();
    const text = await readFile(profiles, "utf8");
    expect(text).not.toContain(FAKE_KEY);
    expect(JSON.parse(text)).toMatchObject({
      version: 2,
      profiles: {
        default: {
          endpoint: cloud.url,
          store: "keychain",
          teams: { acme: { store: "keychain" } },
        },
      },
    });
    expect(JSON.parse(text).profiles.default.teams.side).toBeUndefined();
  });

  test("forces the plain file with SPROUTBOAT_INSECURE_STORAGE through the CLI, with the flow's lines", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch();
      const credentials = join(configDir, "sproutboat", "credentials.json");
      await writeFile(credentials, legacyLogin(cloud.url));
      const run = await cli(configDir, project, ["whoami"], {
        SPROUTBOAT_INSECURE_STORAGE: "1",
        SPROUTBOAT_API_URL: cloud.url,
      });
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("… moving saved logins into the plain file (one time)\n");
      expect(run.stdout).toContain("✓ acme             key saved in plain file\n");
      expect(run.stdout).toContain("✓ cleaned          keys removed from credentials.json and profiles.json\n");
      expect(run.stderr).toContain(
        "✗ side             key refused by the server, dropped\n  next: sproutboat login --account side\n",
      );
      expect(run.stderr).toContain("! sproutboat versions older than this one no longer see this login\n");
      expect(run.stdout).toContain(
        `✓ acme (Acme Inc)  developer · CLI on testbox (older key, id ends 7f2a)\n  email     robin@example.test\n  store     plain file at ${join(configDir, "sproutboat", "logins.json")}\n`,
      );
      expect(run.stderr).not.toContain("could not check");
      const store = JSON.parse(await readFile(join(configDir, "sproutboat", "logins.json"), "utf8"));
      expect(store.profiles.default.teams.acme).toMatchObject({ store: "file", token: FAKE_KEY });
      expect(await Bun.file(credentials).exists()).toBe(false);
    } finally {
      cloud.stop();
    }
  });

  test("offline: the keys move unchecked, the old file goes, and the warning is printed once, in that run only", async () => {
    const { configDir, project } = await scratch();
    const folder = join(configDir, "sproutboat");
    await writeFile(join(folder, "credentials.json"), legacyLogin("http://127.0.0.1:1"));
    // The plain file, never the real keychain: this runs on developer Macs too.
    const plainFile = { SPROUTBOAT_INSECURE_STORAGE: "1" };
    const first = await cli(configDir, project, ["whoami"], plainFile);
    expect(first.code).toBe(1);
    expect(first.stdout).toContain("✓ acme             key saved in plain file, not checked yet\n");
    expect(first.stdout).toContain("✓ side             key saved in plain file, not checked yet\n");
    expect(first.stderr.split("did not answer").length - 1).toBe(1);
    expect(first.stderr).toContain("! 127.0.0.1:1 did not answer: its keys are checked the first time they are used\n");
    expect(first.stderr).not.toContain("not moved yet");
    expect(await readdir(folder)).toEqual(["logins.json"]);
    const stored = JSON.parse(await readFile(join(folder, "logins.json"), "utf8"));
    expect(stored.profiles.default.teams.acme).toMatchObject({ store: "file", unchecked: true, token: FAKE_KEY });
    expect(stored.profiles.default.teams.side).toMatchObject({ store: "file", unchecked: true, token: SIDE_KEY });
    expect(first.stdout).toContain(`  store     plain file at ${join(folder, "logins.json")}, not checked yet\n`);
    const second = await cli(configDir, project, ["whoami"], plainFile);
    expect(second.code).toBe(1);
    expect(second.stderr).not.toContain("did not answer");
    expect(second.stdout).not.toContain("moving saved logins");
  });

  test("whoami only reads the stored key: it prints no plain-text warning, run after run", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch();
      await writeFile(
        join(configDir, "sproutboat", "logins.json"),
        JSON.stringify({
          version: 2,
          activeProfile: "default",
          profiles: {
            default: {
              endpoint: cloud.url,
              kind: "cloud",
              team: "acme",
              store: "file",
              teams: {
                acme: {
                  id: "org_acme",
                  name: "Acme Inc",
                  role: "developer",
                  keyId: "key_7f2a",
                  keyName: "CLI on macbook-air.local (2026-12-15, 4k7f)",
                  store: "file",
                  token: FAKE_KEY,
                },
              },
            },
          },
        }),
      );
      const path = join(configDir, "sproutboat", "logins.json");
      for (let round = 0; round < 2; round += 1) {
        const run = await cli(configDir, project, ["whoami"]);
        expect(run.code).toBe(0);
        expect(run.stderr).toBe("");
        expect(run.stdout).toContain(`  store     plain file at ${path}\n`);
      }
    } finally {
      cloud.stop();
    }
  });

  test("a device login falls back to the plain file when Bun.secrets throws, and keeps the keychain item when it works", async () => {
    const cloud = startFakeCloud();
    const { configDir } = await scratch();
    const previous = process.env.SPROUTBOAT_CONFIG_DIR;
    process.env.SPROUTBOAT_CONFIG_DIR = configDir;
    delete process.env.SPROUTBOAT_INSECURE_STORAGE;
    const failing: Keychain = {
      async get() {
        throw new Error("no keychain");
      },
      async set() {
        throw new Error("no keychain");
      },
      async delete() {
        throw new Error("no keychain");
      },
    };
    const flow = () => {
      const state = { clock: 0 };
      const out: string[] = [];
      const err: string[] = [];
      const io: CloudIo = {
        log: (line) => void out.push(line),
        warn: (line) => void err.push(line),
        interactive: false,
        openUrl: () => false,
        sleep: async (ms) => {
          state.clock += ms;
        },
        choose: async (_question, choices) => choices[0]!,
        color: false,
      };
      return { io, state };
    };
    try {
      const first = flow();
      const fallback = await loginAndStore({
        apiUrl: cloud.url,
        io: first.io,
        hostname: "testbox",
        os: "linux x64",
        now: () => first.state.clock,
        keychain: failing,
      });
      expect(fallback).toMatchObject({ slug: "acme", store: "file", fallback: true, forced: false });
      const stored = JSON.parse(await readFile(join(configDir, "sproutboat", "logins.json"), "utf8"));
      expect(stored.profiles.default.teams.acme).toMatchObject({ store: "file", token: FAKE_KEY });
      expect(stored.profiles.default.teams.acme.insecure).toBeUndefined();

      const keychain = memoryKeychain();
      const second = flow();
      const saved = await loginAndStore({
        apiUrl: cloud.url,
        io: second.io,
        hostname: "testbox",
        os: "linux x64",
        now: () => second.state.clock,
        keychain: keychain.backend,
      });
      expect(saved).toMatchObject({ slug: "acme", store: "keychain", fallback: false, forced: false });
      expect(saved.item).toBe(`${new URL(cloud.url).host}/acme`);
      expect(keychain.items.get(saved.item)).toBe(FAKE_KEY);
      const keychainStore = JSON.parse(await readFile(join(configDir, "sproutboat", "logins.json"), "utf8"));
      expect(keychainStore.profiles.default.teams.acme.token).toBeUndefined();
      expect(keychainStore.profiles.default.teams.acme.store).toBe("keychain");
    } finally {
      cloud.stop();
      if (previous === undefined) delete process.env.SPROUTBOAT_CONFIG_DIR;
      else process.env.SPROUTBOAT_CONFIG_DIR = previous;
    }
  });

  test("login --insecure-storage saves the key in plain text in logins.json on purpose, with no warning", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch();
      const run = await cli(configDir, project, [
        "login",
        "--api-url",
        cloud.url,
        "--token",
        FAKE_KEY,
        "--insecure-storage",
      ]);
      expect(run.code).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).toContain("saved the key for acme");
      const store = JSON.parse(await readFile(join(configDir, "sproutboat", "logins.json"), "utf8"));
      expect(store.version).toBe(2);
      expect(store.profiles.default.store).toBe("file");
      expect(store.profiles.default.teams.acme).toMatchObject({ store: "file", token: FAKE_KEY });
      expect(await Bun.file(join(configDir, "sproutboat", "credentials.json")).exists()).toBe(false);
    } finally {
      cloud.stop();
    }
  });
});

const WARNING_HEAD = "no keychain is available here, so the key is saved in plain text";
const warningCount = (text: string) => text.split(WARNING_HEAD).length - 1;

describe("the plain-text warning is printed once per run, and only when a key is saved", () => {
  const failing: Keychain = {
    async get() {
      throw new Error("no keychain");
    },
    async set() {
      throw new Error("no keychain");
    },
    async delete() {
      throw new Error("no keychain");
    },
  };

  test("a migration on a box with no keychain prints it once", async () => {
    const cloud = startFakeCloud();
    const { configDir } = await scratch();
    await writeFile(join(configDir, "sproutboat", "credentials.json"), legacyLogin(cloud.url));
    const previous = process.env.SPROUTBOAT_CONFIG_DIR;
    process.env.SPROUTBOAT_CONFIG_DIR = configDir;
    delete process.env.SPROUTBOAT_INSECURE_STORAGE;
    const { io, err } = captureIo();
    try {
      const result = await ensureLoginStore(io, { keychain: failing });
      expect(result).toEqual({ migrated: true, fallback: true });
    } finally {
      cloud.stop();
      if (previous === undefined) delete process.env.SPROUTBOAT_CONFIG_DIR;
      else process.env.SPROUTBOAT_CONFIG_DIR = previous;
    }
    expect(warningCount(err.join("\n"))).toBe(1);
  });

  // The CLI process has no keychain only on Linux (no session bus); elsewhere it would reach the real one.
  const noKeychainBox = test.skipIf(process.platform !== "linux");

  noKeychainBox("login --token prints it once, and the next whoami prints none", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch();
      const path = join(configDir, "sproutboat", "logins.json");
      const login = await cli(configDir, project, ["login", "--api-url", cloud.url, "--token", FAKE_KEY]);
      expect(login.code).toBe(0);
      expect(login.stderr).toBe(
        [
          `! ${WARNING_HEAD}`,
          `  ${path}  (readable by your user only)`,
          "  in CI, use SPROUTBOAT_API_TOKEN instead of logging in",
          "",
        ].join("\n"),
      );
      const who = await cli(configDir, project, ["whoami"], { SPROUTBOAT_API_URL: cloud.url });
      expect(who.code).toBe(0);
      expect(who.stderr).toBe("");
    } finally {
      cloud.stop();
    }
  });

  noKeychainBox("a login that also migrates the old files prints it once", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch();
      await writeFile(join(configDir, "sproutboat", "credentials.json"), legacyLogin(cloud.url));
      const login = await cli(configDir, project, ["login", "--api-url", cloud.url, "--token", FAKE_KEY]);
      expect(login.code).toBe(0);
      expect(login.stdout).toContain("… moving saved logins into the plain file (one time)\n");
      expect(login.stdout).toContain("saved the key for acme");
      expect(warningCount(login.stderr)).toBe(1);
    } finally {
      cloud.stop();
    }
  });

  noKeychainBox("a migration alone, run by the first command that needs a login, prints it once", async () => {
    const cloud = startFakeCloud();
    try {
      const { configDir, project } = await scratch();
      await writeFile(join(configDir, "sproutboat", "credentials.json"), legacyLogin(cloud.url));
      const first = await cli(configDir, project, ["whoami"], { SPROUTBOAT_API_URL: cloud.url });
      expect(first.code).toBe(0);
      expect(first.stdout).toContain("… moving saved logins into the plain file (one time)\n");
      expect(warningCount(first.stderr)).toBe(1);
      const second = await cli(configDir, project, ["whoami"], { SPROUTBOAT_API_URL: cloud.url });
      expect(second.code).toBe(0);
      expect(warningCount(second.stderr)).toBe(0);
    } finally {
      cloud.stop();
    }
  });
});

describe("the old names-only profiles.json in the old macOS folder", () => {
  // The old place (~/.config/sproutboat) is its own folder only on macOS; elsewhere it is the current one.
  const macOnly = test.skipIf(process.platform !== "darwin");
  const NAMES = (apiUrl: string) =>
    JSON.stringify({ version: 1, activeProfile: "work", profiles: { work: { endpoint: apiUrl } } });

  /** A scratch HOME with the old files in ~/.config/sproutboat, and the plain store forced so no keychain is touched. */
  async function oldPlace(names: string | undefined, apiUrl: string) {
    const { project } = await scratch();
    const home = await mkdtemp(join(tmpdir(), "sb-oldplace-"));
    roots.push(home);
    const folder = join(home, ".config", "sproutboat");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "credentials.json"), legacyLogin(apiUrl));
    if (names !== undefined) await writeFile(join(folder, "profiles.json"), names);
    const run = () => {
      const env: Record<string, string | undefined> = cliEnv("", {
        HOME: home,
        SPROUTBOAT_INSECURE_STORAGE: "1",
        SPROUTBOAT_API_URL: apiUrl,
      });
      delete env.SPROUTBOAT_CONFIG_DIR;
      delete env.XDG_CONFIG_HOME;
      const child = Bun.spawn([process.execPath, MAIN, "whoami"], {
        cwd: project,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      return child.exited;
    };
    return { folder, newFile: join(home, "Library", "Preferences", "sproutboat", "logins.json"), run };
  }

  macOnly("is folded into the new file and then removed with credentials.json", async () => {
    const cloud = startFakeCloud();
    try {
      const { folder, newFile, run } = await oldPlace(NAMES(cloud.url), cloud.url);
      expect(await run()).toBe(0);
      expect(await Bun.file(join(folder, "credentials.json")).exists()).toBe(false);
      expect(await Bun.file(join(folder, "profiles.json")).exists()).toBe(false);
      const store = JSON.parse(await readFile(newFile, "utf8"));
      expect(store.version).toBe(2);
      expect(store.activeProfile).toBe("work");
      expect(store.profiles.work.teams.acme).toMatchObject({ store: "file", token: FAKE_KEY });
    } finally {
      cloud.stop();
    }
  });

  macOnly("a file that is not the old names format is never read or deleted", async () => {
    const cloud = startFakeCloud();
    try {
      for (const text of [JSON.stringify({ version: 2, profiles: {} }), "not json at all"]) {
        const { folder, newFile, run } = await oldPlace(text, cloud.url);
        expect(await run()).toBe(0);
        expect(await Bun.file(join(folder, "credentials.json")).exists()).toBe(false);
        expect(await readFile(join(folder, "profiles.json"), "utf8")).toBe(text);
        const store = JSON.parse(await readFile(newFile, "utf8"));
        expect(store.profiles.default.teams.acme).toMatchObject({ store: "file", token: FAKE_KEY });
      }
    } finally {
      cloud.stop();
    }
  });
});
