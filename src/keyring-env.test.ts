import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLoginStore, loginAndStore, resolveSession, storeGivenKey, type CloudIo } from "./cloud";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import { saveTeam, savedProfile, storageChoice, type TeamInput } from "./credentials";
import { keyringPreferenceFromEnv, KeyringRequiredError, type Keychain } from "./keychain";

const MAIN = join(import.meta.dir, "main.ts");
const CLOUD = "https://dash.sproutboat.com";
const team = (slug: string): TeamInput => ({
  token: `sbk_${slug}`,
  id: `org_${slug}`,
  name: slug.toUpperCase(),
  role: "developer",
  keyId: `key_${slug}7f2a`,
  keyName: "CLI on testbox (2026-12-20, 4k7f)",
});

function memoryKeychain(fail = false) {
  const items = new Map<string, string>();
  const backend: Keychain = {
    async get(name) {
      if (fail) throw new Error("no keychain");
      return items.get(name) ?? null;
    },
    async set(name, value) {
      if (fail) throw new Error("no keychain");
      items.set(name, value);
    },
    async delete(name) {
      if (fail) throw new Error("no keychain");
      items.delete(name);
    },
  };
  return { items, backend };
}

const VARIABLES = ["SPROUTBOAT_AUTH_USE_KEYRING", "SPROUTBOAT_INSECURE_STORAGE", "SPROUTBOAT_CONFIG_DIR"] as const;
let root: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
  root = await mkdtemp(join(tmpdir(), "sb-keyring-"));
  process.env.SPROUTBOAT_CONFIG_DIR = root;
  await mkdir(join(root, "sproutboat"), { recursive: true });
});
afterEach(async () => {
  for (const name of VARIABLES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  await rm(root, { recursive: true, force: true });
});

const storeText = () => readFile(join(root, "sproutboat", "profiles.json"), "utf8");

function captureIo(interactive = false) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CloudIo = {
    log: (line) => void out.push(line),
    warn: (line) => void err.push(line),
    interactive,
    openUrl: () => false,
    sleep: async () => {},
    choose: async (_question, choices) => choices[0]!,
    color: false,
  };
  return { io, out, err };
}

describe("SPROUTBOAT_AUTH_USE_KEYRING and the other ways to choose the store", () => {
  test("reads true and false (and 1 and 0); anything else is no override", () => {
    const read = (value: string | undefined) => keyringPreferenceFromEnv({ SPROUTBOAT_AUTH_USE_KEYRING: value });
    expect([read("true"), read("TRUE"), read("1"), read(" true ")]).toEqual([true, true, true, true]);
    expect([read("false"), read("False"), read("0")]).toEqual([false, false, false]);
    expect([read(undefined), read(""), read("yes"), read("flase")]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("precedence: the variable, then this call's flag or SPROUTBOAT_INSECURE_STORAGE, then the saved choice, then the default", () => {
    expect(storageChoice({})).toBe("default");
    expect(storageChoice({ insecure: true })).toBe("file");
    expect(storageChoice({}, { insecure: true })).toBe("file");
    process.env.SPROUTBOAT_INSECURE_STORAGE = "1";
    expect(storageChoice({})).toBe("file");
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "true";
    expect(storageChoice({ insecure: true }, { insecure: true })).toBe("keyring");
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "false";
    expect(storageChoice({})).toBe("file");
    delete process.env.SPROUTBOAT_INSECURE_STORAGE;
    expect(storageChoice({})).toBe("file");
  });

  test("=false saves in the plain file with no fallback flag, and marks the choice as on purpose", async () => {
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "false";
    const keychain = memoryKeychain();
    const result = await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend });
    expect(result).toMatchObject({ store: "file", fallback: false, forced: true });
    expect(keychain.items.size).toBe(0);
    expect(JSON.parse(await storeText()).profiles.default.teams.acme).toMatchObject({
      store: "file",
      insecure: true,
      token: "sbk_acme",
    });
  });

  test("=true saves in the keychain, and fails hard with no fallback and no file when the keychain does not answer", async () => {
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "true";
    const working = memoryKeychain();
    expect(await saveTeam(CLOUD, "acme", team("acme"), { keychain: working.backend })).toMatchObject({
      store: "keychain",
      fallback: false,
    });
    expect(working.items.get("dash.sproutboat.com/acme")).toBe("sbk_acme");

    const broken = memoryKeychain(true);
    const failure = await saveTeam(CLOUD, "beta", team("beta"), { keychain: broken.backend }).catch((e) => e);
    expect(failure).toBeInstanceOf(KeyringRequiredError);
    expect(failure.failure.next).toBe("unset SPROUTBOAT_AUTH_USE_KEYRING, or set it to false to use the plain file");
    expect(Object.keys((await savedProfile(CLOUD))!.teams)).toEqual(["acme"]);
    expect(await storeText()).not.toContain("sbk_beta");
  });

  test("the default falls back to the plain file with the fallback flag (the one warning)", async () => {
    const result = await saveTeam(CLOUD, "acme", team("acme"), { keychain: memoryKeychain(true).backend });
    expect(result).toMatchObject({ store: "file", fallback: true, forced: false });
    expect(JSON.parse(await storeText()).profiles.default.teams.acme.insecure).toBeUndefined();
  });

  test("an explicit file choice (--insecure-storage or SPROUTBOAT_INSECURE_STORAGE) never raises the fallback flag", async () => {
    const broken = memoryKeychain(true).backend;
    expect(await saveTeam(CLOUD, "a", team("a"), { keychain: broken, insecure: true })).toMatchObject({
      fallback: false,
      forced: true,
    });
    process.env.SPROUTBOAT_INSECURE_STORAGE = "1";
    expect(await saveTeam(CLOUD, "b", team("b"), { keychain: broken })).toMatchObject({
      fallback: false,
      forced: true,
    });
  });

  test("the variable wins over the flag and the environment switch when they conflict", async () => {
    const keychain = memoryKeychain();
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "true";
    process.env.SPROUTBOAT_INSECURE_STORAGE = "1";
    const result = await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend, insecure: true });
    expect(result).toMatchObject({ store: "keychain", forced: false });
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "false";
    delete process.env.SPROUTBOAT_INSECURE_STORAGE;
    expect(await saveTeam(CLOUD, "beta", team("beta"), { keychain: keychain.backend })).toMatchObject({
      store: "file",
      forced: true,
    });
  });

  test("a saved choice keeps the file for the next login, and the variable still overrides it", async () => {
    const keychain = memoryKeychain();
    await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend, insecure: true });
    // No flag this time: the team was saved on purpose in the file, so the key goes there again, silently.
    expect(await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend })).toMatchObject({
      store: "file",
      fallback: false,
      forced: true,
    });
    expect(keychain.items.size).toBe(0);
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "true";
    expect(await saveTeam(CLOUD, "acme", team("acme"), { keychain: keychain.backend })).toMatchObject({
      store: "keychain",
    });
  });

  test("the variable is read again on every call", async () => {
    const keychain = memoryKeychain();
    const options = { keychain: keychain.backend };
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "false";
    expect((await saveTeam(CLOUD, "one", team("one"), options)).store).toBe("file");
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "true";
    expect((await saveTeam(CLOUD, "two", team("two"), options)).store).toBe("keychain");
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "false";
    expect((await saveTeam(CLOUD, "three", team("three"), options)).store).toBe("file");
    delete process.env.SPROUTBOAT_AUTH_USE_KEYRING;
    expect((await saveTeam(CLOUD, "four", team("four"), options)).store).toBe("keychain");
  });

  test("=true stops a login before it asks the Cloud anything, with the shared failure shape", async () => {
    process.env.SPROUTBOAT_AUTH_USE_KEYRING = "true";
    const { io } = captureIo();
    const error = await loginAndStore({
      apiUrl: "http://127.0.0.1:1",
      io,
      hostname: "testbox",
      os: "linux x64",
      keychain: memoryKeychain(true).backend,
    }).catch((e) => e);
    expect(error.message).toContain("no ");
    expect(error.failure).toEqual({
      what: expect.stringContaining("(SPROUTBOAT_AUTH_USE_KEYRING=true)"),
      why: "the key is never saved in plain text while the keychain is required",
      next: "unset SPROUTBOAT_AUTH_USE_KEYRING, or set it to false to use the plain file",
    });
    const given = await storeGivenKey("http://127.0.0.1:1", FAKE_KEY, { keychain: memoryKeychain(true).backend }).catch(
      (e) => e,
    );
    expect(given.failure?.next).toContain("SPROUTBOAT_AUTH_USE_KEYRING");
  });

  test("=true with no keychain stops a migration and leaves the old files where they are", async () => {
    const cloud = startFakeCloud();
    try {
      const old = JSON.stringify({
        version: 1,
        activeApiUrl: cloud.url,
        profiles: {
          [cloud.url]: {
            token: FAKE_KEY,
            kind: "cloud",
            team: "acme",
            teams: {
              acme: { token: FAKE_KEY, id: "org_acme", name: "Acme Inc", role: "developer", keyId: "k", keyName: "n" },
            },
          },
        },
      });
      const credentials = join(root, "sproutboat", "credentials.json");
      await writeFile(credentials, old);
      process.env.SPROUTBOAT_AUTH_USE_KEYRING = "true";
      const { io } = captureIo();
      const error = await ensureLoginStore(io, { keychain: memoryKeychain(true).backend }).catch((e) => e);
      expect(error.failure?.next).toContain("SPROUTBOAT_AUTH_USE_KEYRING");
      expect(await readFile(credentials, "utf8")).toBe(old);
      expect(await Bun.file(join(root, "sproutboat", "profiles.json")).exists()).toBe(false);
    } finally {
      cloud.stop();
    }
  });

  test("a login that starts by itself (a Cloud command with no login) warns once when it saves in plain text", async () => {
    const { io, err } = captureIo(true);
    const login = async () => ({
      slug: "acme",
      team: team("acme"),
      fallback: true,
      keyPath: join(root, "sproutboat", "profiles.json"),
    });
    const session = await resolveSession({ apiUrl: "https://x.test", io, env: {}, login });
    expect(session.slug).toBe("acme");
    expect(err.filter((line) => line.includes("no keychain is available here"))).toHaveLength(1);
    const quiet = captureIo(true);
    await resolveSession({
      apiUrl: "https://y.test",
      io: quiet.io,
      env: {},
      login: async () => ({ slug: "acme", team: team("acme"), fallback: false, keyPath: "/x" }),
    });
    expect(quiet.err).toEqual([]);
  });
});

describe("the variable through the CLI process", () => {
  const roots: string[] = [];
  afterAll(() => Promise.all(roots.map((path) => rm(path, { recursive: true, force: true }))));

  async function cli(args: string[], env: Record<string, string>) {
    const base = await mkdtemp(join(tmpdir(), "sb-keyring-cli-"));
    roots.push(base);
    const processEnv = { ...process.env };
    for (const name of [...VARIABLES, "SPROUTBOAT_API_URL", "SPROUTBOAT_API_TOKEN", "DBUS_SESSION_BUS_ADDRESS"])
      delete processEnv[name];
    const child = Bun.spawn([process.execPath, MAIN, ...args], {
      cwd: base,
      env: {
        ...processEnv,
        SPROUTBOAT_CONFIG_DIR: join(base, "config"),
        SPROUTBOAT_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
        CI: "",
        ...env,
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
    return { code, stdout, stderr, file: join(base, "config", "sproutboat", "profiles.json") };
  }

  test("=false saves the key in the plain file with no warning (nothing touches a keychain)", async () => {
    const cloud = startFakeCloud();
    try {
      const run = await cli(["login", "--api-url", cloud.url, "--token", FAKE_KEY], {
        SPROUTBOAT_AUTH_USE_KEYRING: "false",
      });
      expect(run.code).toBe(0);
      expect(run.stderr).toBe("");
      expect(JSON.parse(await readFile(run.file, "utf8")).profiles.default.teams.acme).toMatchObject({
        store: "file",
        token: FAKE_KEY,
      });
    } finally {
      cloud.stop();
    }
  });

  // Only Linux without a session bus is known to have no keychain in the child process.
  const noKeychainBox = test.skipIf(process.platform !== "linux");

  noKeychainBox("=true with no keychain fails with ✗, one line why and next, and saves nothing", async () => {
    const cloud = startFakeCloud();
    try {
      const run = await cli(["login", "--api-url", cloud.url, "--token", FAKE_KEY], {
        SPROUTBOAT_AUTH_USE_KEYRING: "true",
      });
      expect(run.code).toBe(1);
      expect(run.stderr).toBe(
        [
          "✗ no Linux secret service is available here (SPROUTBOAT_AUTH_USE_KEYRING=true)",
          "  the key is never saved in plain text while the keychain is required",
          "  next: unset SPROUTBOAT_AUTH_USE_KEYRING, or set it to false to use the plain file",
          "",
        ].join("\n"),
      );
      expect(await Bun.file(run.file).exists()).toBe(false);
    } finally {
      cloud.stop();
    }
  });

  noKeychainBox("the default with no keychain falls back and warns once", async () => {
    const cloud = startFakeCloud();
    try {
      const run = await cli(["login", "--api-url", cloud.url, "--token", FAKE_KEY], {});
      expect(run.code).toBe(0);
      expect(run.stderr.split("no keychain is available here").length - 1).toBe(1);
    } finally {
      cloud.stop();
    }
  });
});
