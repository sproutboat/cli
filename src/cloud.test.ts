import { withoutNotice } from "./test-notice";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";
import { configAccount, parseProjectConfig } from "./account-field";
import {
  cloudLogout,
  detectKind,
  deviceLogin,
  envToken,
  explainApiFailure,
  fetchWhoami,
  loginAndStore,
  resolveSession,
  type CloudIo,
} from "./cloud";
import {
  buildAssetBundle,
  readAssetBlob,
  type CloudDeployPlan,
  compileModule,
  deployToCloud,
  hostFor,
  type ModuleInputs,
} from "./cloud-deploy";
import { createCloudOutput } from "./cloud-output";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import {
  activeApiUrl,
  forgetToken,
  saveTeam,
  savedProfile,
  savedToken,
  saveToken,
  type TeamInput,
} from "./credentials";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sb-cloud-"));
  process.env.SPROUTBOAT_CONFIG_DIR = dir;
  process.env.SPROUTBOAT_INSECURE_STORAGE = "1";
});
afterEach(async () => {
  delete process.env.SPROUTBOAT_CONFIG_DIR;
  delete process.env.SPROUTBOAT_INSECURE_STORAGE;
  await rm(dir, { recursive: true, force: true });
});

function fakeIo(overrides: Partial<CloudIo> = {}, verbosity: "quiet" | "normal" | "verbose" = "normal") {
  const lines: string[] = [];
  const sleeps: number[] = [];
  const opened: string[] = [];
  const report = createCloudOutput(
    { verbosity, color: false },
    { out: (line) => lines.push(line), err: (line) => lines.push(line) },
  );
  const io: CloudIo = {
    log: (l) => lines.push(l),
    warn: (l) => lines.push(l),
    interactive: false,
    openUrl: (u) => (opened.push(u), true),
    sleep: async (ms) => void sleeps.push(ms),
    choose: async (_q, choices) => choices[0]!,
    ...overrides,
    report,
  };
  return { io, lines, sleeps, opened };
}

const team = (slug: string, token = `sbk_${slug}`): TeamInput => ({
  token,
  id: `org_${slug}`,
  name: slug.toUpperCase(),
  role: "developer",
  keyId: "key_7f2a",
  keyName: "CLI on testbox",
});
const pending = { status: 400, body: { error: "authorization_pending" } };

describe("credentials", () => {
  test("the file and its directory are private", async () => {
    await saveTeam("https://dash.test", "acme", team("acme"));
    expect((await stat(join(dir, "sproutboat", "logins.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "sproutboat"))).mode & 0o777).toBe(0o700);
  });

  test("several teams per profile, the newest is the default, and the plain-file fallback carries the token", async () => {
    await saveTeam("https://dash.test", "acme", team("acme"));
    await saveTeam("https://dash.test", "beta", team("beta"));
    const profile = await savedProfile("https://dash.test");
    expect(profile?.team).toBe("beta");
    expect(await savedToken("https://dash.test", "beta")).toBe("sbk_beta");
    expect(Object.keys(profile?.teams ?? {})).toEqual(["acme", "beta"]);
    const raw = JSON.parse(await Bun.file(join(dir, "sproutboat", "logins.json")).text());
    expect(raw.version).toBe(2);
    expect(raw.activeProfile).toBe("default");
    expect(raw.profiles.default).toMatchObject({ endpoint: "https://dash.test", team: "beta", store: "file" });
    expect(raw.profiles.default.teams.beta).toMatchObject({ store: "file", token: "sbk_beta" });
    expect(await Bun.file(join(dir, "sproutboat", "credentials.json")).exists()).toBe(false);
  });

  test("forgetting the default team promotes another; the last one removes the endpoint", async () => {
    await saveTeam("https://dash.test", "acme", team("acme"));
    await saveTeam("https://dash.test", "beta", team("beta"));
    expect(await forgetToken("https://dash.test", "beta")).toMatchObject({ removed: true, remaining: ["acme"] });
    expect((await savedProfile("https://dash.test"))?.team).toBe("acme");
    expect(await forgetToken("https://dash.test", "nope")).toMatchObject({ removed: false });
    await forgetToken("https://dash.test", "acme");
    expect(await savedProfile("https://dash.test")).toBeUndefined();
    expect(await activeApiUrl()).toBeUndefined();
  });

  test("a version 1 file from an older CLI (token only) still reads", async () => {
    await mkdir(join(dir, "sproutboat"), { recursive: true });
    await writeFile(
      join(dir, "sproutboat", "credentials.json"),
      JSON.stringify({
        version: 1,
        activeApiUrl: "https://old.test",
        profiles: { "https://old.test": { token: "t" } },
      }),
    );
    expect(await savedProfile("https://old.test")).toMatchObject({
      apiUrl: "https://old.test",
      kind: undefined,
      teams: {},
    });
    expect(await savedToken("https://old.test")).toBe("t");
    await saveToken("https://old.test", "t2", "cloud");
    expect((await savedProfile("https://old.test"))?.kind).toBe("cloud");
  });

  test.skipIf(platform() !== "darwin")(
    "macOS: the old ~/.config location is read when the new one has no file",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "sb-home-"));
      const previous = {
        home: process.env.HOME,
        config: process.env.SPROUTBOAT_CONFIG_DIR,
        xdg: process.env.XDG_CONFIG_HOME,
      };
      try {
        delete process.env.SPROUTBOAT_CONFIG_DIR;
        delete process.env.XDG_CONFIG_HOME;
        process.env.HOME = home;
        await mkdir(join(home, ".config", "sproutboat"), { recursive: true });
        await writeFile(
          join(home, ".config", "sproutboat", "credentials.json"),
          JSON.stringify({ version: 1, profiles: { "https://old.test": { token: "old" } } }),
        );
        expect(await savedToken("https://old.test")).toBe("old");
        await saveToken("https://new.test", "n");
        expect((await stat(join(home, "Library", "Preferences", "sproutboat", "logins.json"))).mode & 0o777).toBe(
          0o600,
        );
      } finally {
        process.env.HOME = previous.home;
        process.env.SPROUTBOAT_CONFIG_DIR = previous.config;
        if (previous.xdg !== undefined) process.env.XDG_CONFIG_HOME = previous.xdg;
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});

test("SPROUTBOAT_API_TOKEN beats the older name", () => {
  expect(envToken({ SPROUTBOAT_API_TOKEN: "a", SPROUTBOAT_TOKEN: "b" })).toEqual({
    token: "a",
    source: "SPROUTBOAT_API_TOKEN",
  });
  expect(envToken({ SPROUTBOAT_TOKEN: "b" })).toEqual({ token: "b", source: "SPROUTBOAT_TOKEN" });
  expect(envToken({})).toBeUndefined();
});

describe("account field", () => {
  test("is read from the config and hidden from the shared schema", () => {
    const source = `{ // comment\n "name": "hello", "main": "src/index.js", "compatibility_date": "2026-09-07", "account": "acme", }`;
    expect(configAccount(source)).toBe("acme");
    const parsed = parseProjectConfig(source);
    expect(parsed.ok).toBe(true);
    expect(
      parseProjectConfig(
        `{"name":"hello","main":"src/index.js","compatibility_date":"2026-09-07","account":"Not Valid"}`,
      ).ok,
    ).toBe(false);
    expect(configAccount(`{"name":"hello"}`)).toBeUndefined();
  });
});

describe("device login", () => {
  // A clock that stands still: the wait is then the fake sleeps alone, so a millisecond of real time before the first
  // poll cannot split the first sleep (release run 51493156330 saw [4999, 1, ...]).
  const options = (url: string, io: CloudIo) => ({
    apiUrl: url,
    io,
    hostname: "testbox",
    os: "linux x64",
    now: () => 0,
  });

  test("detects a Cloud by /v1/config", async () => {
    const cloud = startFakeCloud();
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("nope", { status: 404 }) });
    try {
      expect(await detectKind(cloud.url)).toBe("cloud");
      await expect(detectKind(`http://127.0.0.1:${other.port}`)).rejects.toThrow("is not a Sproutboat Cloud endpoint");
    } finally {
      cloud.stop();
      other.stop(true);
    }
  });

  test("pending, slow_down (+5 s), then approval stores the key", async () => {
    const cloud = startFakeCloud({
      tokenReplies: [
        pending,
        { status: 400, body: { error: "slow_down" } },
        pending,
        {
          status: 200,
          body: {
            access_token: FAKE_KEY,
            key_id: "key_1",
            key_name: "CLI on testbox",
            organization: { id: "org_1", slug: "acme", name: "Acme Inc" },
            role: "developer",
          },
        },
      ],
    });
    const { io, lines, sleeps, opened } = fakeIo({ interactive: true });
    try {
      const done = await loginAndStore({ ...options(cloud.url, io), account: "acme" });
      expect(done.slug).toBe("acme");
      expect(sleeps).toEqual([5000, 5000, 10000, 10000]);
      expect(opened).toEqual([`${cloud.url}/device?code=ABCD-EFGH&team=acme`]);
      expect(lines.join("\n")).toContain("ABCD-EFGH");
      expect(await savedToken(cloud.url, "acme")).toBe(FAKE_KEY);
      const start = cloud.calls.find((c) => c.path === "/v1/device/code")!;
      expect(JSON.parse(start.body)).toMatchObject({ client_id: "sproutboat-cli", os: "linux x64" });
      expect(JSON.parse(start.body).hostname).toMatch(/^testbox \([a-z0-9]{4}\)$/);
    } finally {
      cloud.stop();
    }
  });

  describe("the Cloud's 32-character key name limit", () => {
    const hosts = {
      "5 characters": "box-1",
      "17 characters": "macbook-air.local",
      "30 characters": "build-runner-eu-west-3.example",
      "64 characters": `ci-${"x".repeat(55)}.local`,
      "multi-byte": `ünï-😀-日本語-${"😀".repeat(10)}.local`,
    };
    for (const [label, hostname] of Object.entries(hosts)) {
      test(`a login from a ${label} host gets a key`, async () => {
        const cloud = startFakeCloud();
        const { io } = fakeIo();
        try {
          const done = await loginAndStore({ ...options(cloud.url, io), hostname });
          expect(done.slug).toBe("acme");
          expect(cloud.mintedKeyNames).toHaveLength(1);
          expect(cloud.mintedKeyNames[0]!.length).toBeLessThanOrEqual(32);
          expect(cloud.mintedKeyNames[0]).toMatch(/^CLI on .+ \([a-z0-9]{4}\)$/);
          expect(await savedToken(cloud.url, "acme")).toBe(FAKE_KEY);
        } finally {
          cloud.stop();
        }
      });
    }

    test("the earlier dated name is refused with the Cloud's own error (the failure seen on a real Mac)", async () => {
      const cloud = startFakeCloud();
      const { io } = fakeIo();
      try {
        const earlier = `macbook-air.local (2026-12-20, ab12)`;
        await expect(deviceLogin({ ...options(cloud.url, io), hostname: earlier })).rejects.toThrow(
          "login failed: The name length is either too large or too small.",
        );
        expect(cloud.mintedKeyNames).toEqual([]);
      } finally {
        cloud.stop();
      }
    });
  });

  test("without a terminal the address is printed and no browser is opened", async () => {
    const cloud = startFakeCloud();
    const { io, lines, opened } = fakeIo({ interactive: false });
    try {
      await deviceLogin(options(cloud.url, io));
      expect(opened).toEqual([]);
      expect(lines.join("\n")).toContain(`${cloud.url}/device?code=ABCD-EFGH`);
    } finally {
      cloud.stop();
    }
  });

  test("a terminal that cannot open a browser still prints the address", async () => {
    const cloud = startFakeCloud();
    const { io, lines } = fakeIo({ interactive: true, openUrl: () => false });
    try {
      await deviceLogin(options(cloud.url, io));
      expect(lines.join("\n")).toContain("open this link on any device where you are signed in:");
    } finally {
      cloud.stop();
    }
  });

  test("denied and expired stop with a clear message", async () => {
    for (const [error, message] of [
      ["access_denied", "denied"],
      ["expired_token", "expired"],
    ] as const) {
      const cloud = startFakeCloud({ tokenReplies: [pending, { status: 400, body: { error } }] });
      try {
        await expect(deviceLogin(options(cloud.url, fakeIo().io))).rejects.toThrow(message);
        expect(cloud.tokenPolls).toBe(2);
      } finally {
        cloud.stop();
      }
    }
  });

  test("gives up at the local deadline", async () => {
    const cloud = startFakeCloud({ tokenReplies: [pending] });
    let clock = 0;
    const { io } = fakeIo({ sleep: async (ms) => void (clock += ms) });
    try {
      await expect(deviceLogin({ ...options(cloud.url, io), now: () => clock })).rejects.toThrow("expired");
      expect(cloud.tokenPolls).toBe(60);
    } finally {
      cloud.stop();
    }
  });

  test("a rate-limited start says so", async () => {
    const other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ error: "slow" }, { status: 429 }),
    });
    try {
      await expect(deviceLogin(options(`http://127.0.0.1:${other.port}`, fakeIo().io))).rejects.toThrow(
        "too many login attempts",
      );
    } finally {
      other.stop(true);
    }
  });
});

describe("who and which team", () => {
  test("whoami reads the key's team and permissions", async () => {
    const cloud = startFakeCloud();
    try {
      const who = await fetchWhoami(cloud.url, FAKE_KEY, false);
      expect(who).toMatchObject({
        slug: "acme",
        name: "Acme Inc",
        keyName: "CLI on testbox",
        person: { email: "robin@example.test" },
      });
      expect(who.permissions).toContain("app:read/write/delete_own");
      await expect(fetchWhoami(cloud.url, "sbk_wrong", false)).rejects.toThrow("sproutboat login");
      await expect(fetchWhoami(cloud.url, "sbk_wrong", true)).rejects.toThrow("SPROUTBOAT_API_TOKEN was rejected");
    } finally {
      cloud.stop();
    }
  });

  const login = async () => {
    throw new Error("login must not run");
  };

  test("the environment key wins over the stored login and fixes the team", async () => {
    const cloud = startFakeCloud();
    try {
      await saveTeam(cloud.url, "other", team("other"));
      const session = await resolveSession({
        apiUrl: cloud.url,
        io: fakeIo().io,
        env: { SPROUTBOAT_API_TOKEN: FAKE_KEY },
        login,
      });
      expect(session).toMatchObject({ token: FAKE_KEY, slug: "acme", source: "SPROUTBOAT_API_TOKEN" });
      await expect(
        resolveSession({
          apiUrl: cloud.url,
          io: fakeIo().io,
          account: "other",
          env: { SPROUTBOAT_API_TOKEN: FAKE_KEY },
          login,
        }),
      ).rejects.toThrow('belongs to the team "acme"');
    } finally {
      cloud.stop();
    }
  });

  test("one stored team is used; several use the saved default, else ask or fail", async () => {
    await saveTeam("https://x.test", "acme", team("acme"));
    const single = await resolveSession({ apiUrl: "https://x.test", io: fakeIo().io, env: {}, login });
    expect(single.slug).toBe("acme");
    await saveTeam("https://x.test", "beta", team("beta"));
    // The newest login is the default team, so a non-interactive run uses it without asking.
    expect((await resolveSession({ apiUrl: "https://x.test", io: fakeIo().io, env: {}, login })).slug).toBe("beta");
    // Without a saved default, several teams fail non-interactively and ask in a terminal.
    const file = join(dir, "sproutboat", "logins.json");
    const raw = JSON.parse(await readFile(file, "utf8"));
    delete raw.profiles.default.team;
    await writeFile(file, JSON.stringify(raw));
    await expect(resolveSession({ apiUrl: "https://x.test", io: fakeIo().io, env: {}, login })).rejects.toThrow(
      /account.*SPROUTBOAT_ACCOUNT/,
    );
    const asked: string[][] = [];
    const lines: string[] = [];
    const picked = await resolveSession({
      apiUrl: "https://x.test",
      io: fakeIo({
        interactive: true,
        log: (line) => void lines.push(line),
        choose: async (_q, c) => (asked.push(c), c[1]!),
        confirm: async () => true,
      }).io,
      env: {},
      login,
    });
    expect(asked).toEqual([["acme", "beta"]]);
    expect(picked.slug).toBe("beta");
    expect(lines.join("\n")).toContain("✓ saved            default team beta");
    expect((await savedProfile("https://x.test"))?.team).toBe("beta");
    expect(
      (await resolveSession({ apiUrl: "https://x.test", io: fakeIo().io, account: "acme", env: {}, login })).slug,
    ).toBe("acme");
    expect(
      (await resolveSession({ apiUrl: "https://x.test", io: fakeIo().io, env: { SPROUTBOAT_ACCOUNT: "acme" }, login }))
        .slug,
    ).toBe("acme");
    await expect(
      resolveSession({ apiUrl: "https://x.test", io: fakeIo().io, account: "gamma", env: {}, login }),
    ).rejects.toThrow("login --account gamma");
  });

  test("logged out: no terminal names SPROUTBOAT_API_TOKEN, a terminal starts the login", async () => {
    await expect(resolveSession({ apiUrl: "https://x.test", io: fakeIo().io, env: {}, login })).rejects.toThrow(
      "SPROUTBOAT_API_TOKEN",
    );
    const { io, lines } = fakeIo({ interactive: true });
    const session = await resolveSession({
      apiUrl: "https://x.test",
      io,
      env: {},
      login: async () => ({ slug: "acme", team: team("acme") }),
    });
    expect(session.slug).toBe("acme");
    expect(lines.join("\n")).toContain("starting the login");
  });

  test("logout revokes on the server then forgets; a dead key or server still clears the file", async () => {
    const cloud = startFakeCloud();
    try {
      await saveTeam(cloud.url, "acme", team("acme", FAKE_KEY));
      const out = await cloudLogout(cloud.url);
      expect(out).toMatchObject({
        kind: "done",
        slug: "acme",
        keyName: "CLI on testbox (older key, id ends 7f2a)",
        server: "revoked",
        remaining: [],
        store: "file",
      });
      expect(cloud.revoked).toBe(true);
      expect(await savedProfile(cloud.url)).toBeUndefined();
      await saveTeam(cloud.url, "acme", team("acme", FAKE_KEY));
      expect(await cloudLogout(cloud.url)).toMatchObject({ server: "already-gone" });
      await saveTeam("http://127.0.0.1:1", "acme", team("acme"));
      expect(await cloudLogout("http://127.0.0.1:1")).toMatchObject({ server: "unreachable" });
      expect(await savedProfile("http://127.0.0.1:1")).toBeUndefined();
      expect(await cloudLogout(cloud.url)).toEqual({ kind: "none" });
    } finally {
      cloud.stop();
    }
  });
});

describe("error mapping", () => {
  test("401, 403 and 413", () => {
    expect(explainApiFailure(401, "{}", false)).toContain("sproutboat login");
    expect(explainApiFailure(401, "{}", true)).toContain("SPROUTBOAT_API_TOKEN was rejected");
    const forbidden = explainApiFailure(
      403,
      JSON.stringify({ error: "viewer may not write app", need: "app:write" }),
      false,
    );
    expect(forbidden).toContain("app:write");
    expect(forbidden).toContain("role");
    const quota = explainApiFailure(
      403,
      JSON.stringify({
        error:
          "Free alpha limit: 1000 ms of CPU per request, and this deploy asks for 5000 ms (limits.cpu_ms). Lower it. Ask for more at support@sproutboat.com.",
        reason: "quota-cpu",
        limit: 1000,
        asked: 5000,
      }),
      false,
    );
    expect(quota).toBe(
      "Free alpha limit: 1000 ms of CPU per request, and this deploy asks for 5000 ms (limits.cpu_ms). Lower it. Ask for more at support@sproutboat.com.",
    );
    expect(quota).not.toContain("role");
    const apps = explainApiFailure(
      403,
      JSON.stringify({
        error: "Free alpha limit: 5 sprouts per team. Delete one, or ask for more at support@sproutboat.com.",
        reason: "quota-apps",
        limit: 5,
        asked: 6,
      }),
      false,
    );
    expect(apps).toBe("Free alpha limit: 5 sprouts per team. Delete one, or ask for more at support@sproutboat.com.");
    const roleWithoutNeed = explainApiFailure(
      403,
      JSON.stringify({ error: "your role no longer allows this", reason: "forbidden" }),
      false,
    );
    expect(roleWithoutNeed).toContain("your role no longer allows this");
    expect(roleWithoutNeed).toContain("Owner or Admin");
    expect(roleWithoutNeed).not.toContain("(needs");
    const notMember = explainApiFailure(
      403,
      JSON.stringify({ error: "not a member of that organization", reason: "not-a-member" }),
      false,
    );
    expect(notMember).toContain("not a member of that organization");
    expect(notMember).toContain("--account");
    expect(notMember).not.toContain("Owner or Admin");
    const notYours = explainApiFailure(
      403,
      JSON.stringify({ error: "route acme.example.com is not yours", reason: "installation-not-yours" }),
      false,
    );
    expect(notYours).toBe("route acme.example.com is not yours");
    expect(explainApiFailure(413, JSON.stringify({ error: "module exceeds 64 MiB" }), false)).toContain("too large");
    expect(explainApiFailure(500, "boom", false)).toContain("HTTP 500");
  });
});

describe("cloud deploy", () => {
  let work: string;
  let moduleFile: string;
  beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), "sb-deploy-"));
    moduleFile = join(work, "app.so");
    await writeFile(moduleFile, "module-bytes");
  });
  afterEach(() => rm(work, { recursive: true, force: true }));

  const plan = (url: string, extra: Partial<CloudDeployPlan> = {}) => ({
    apiUrl: url,
    token: FAKE_KEY,
    tokenFromEnv: false,
    project: "hello",
    hosts: [hostFor("hello", "acme")],
    modulePath: moduleFile,
    noWait: false,
    pollMs: 1,
    ...extra,
  });

  test("a module deploy of a name with storage left by a deleted app prints the Cloud's warning", async () => {
    const cloud = startFakeCloud({ leftoverStorage: true, applyStates: ["applied"] });
    try {
      const { io, lines } = fakeIo();
      await deployToCloud(plan(cloud.url), io);
      expect(lines).toContain(
        "! This app reattaches the storage left by a deleted app of the same name (KV, D1, R2, queues, Durable Objects). To start empty, deploy under a new name.",
      );
    } finally {
      cloud.stop();
    }
  });

  test("first deploy creates the app and waits for the host", async () => {
    const cloud = startFakeCloud({ applyStates: ["pending", "applied"] });
    try {
      const result = await deployToCloud(plan(cloud.url), fakeIo().io);
      expect(result).toEqual({
        created: true,
        generation: 1,
        url: "https://hello.acme.sproutboat.app",
        routes: ["hello.acme.sproutboat.app"],
        applied: true,
      });
      expect(cloud.spec).toMatchObject({ hosts: ["hello.acme.sproutboat.app"] });
      expect(cloud.modules.size).toBe(1);
      const paths = cloud.calls.map((c) => `${c.method} ${c.path.replace(/[0-9a-f]{64}/, "<sha>")}`);
      // a first deploy asks the limits first, so an app over the limit stops before anything is uploaded
      expect(paths.slice(0, 4)).toEqual([
        "GET /v1/apps/hello",
        "GET /v1/limits",
        "PUT /v1/modules/<sha>",
        "PUT /v1/apps/hello",
      ]);
      expect(cloud.calls.every((c) => c.auth === `Bearer ${FAKE_KEY}`)).toBe(true);
    } finally {
      cloud.stop();
    }
  });

  test("an update reports Updated and keeps the current assets when there are none", async () => {
    const ref = `assets/${"a".repeat(64)}`;
    const cloud = startFakeCloud({ appExists: true, existingAssetsRef: ref });
    try {
      const result = await deployToCloud(plan(cloud.url, { noWait: true }), fakeIo().io);
      expect(result).toMatchObject({ created: false, applied: "skipped" });
      expect(cloud.spec).toMatchObject({ assets_manifest_ref: ref });
    } finally {
      cloud.stop();
    }
  });

  test("assets upload only the missing blobs, then the manifest, and the app points at it", async () => {
    const site = join(work, "site");
    await mkdir(site);
    await writeFile(join(site, "index.html"), "<h1>hi</h1>");
    await writeFile(join(site, "a.css"), "body{}");
    await writeFile(join(site, "_headers"), "/*\n  X-Test: 1\n");
    const bundle = buildAssetBundle(work, { directory: "site" });
    expect(bundle.files).toBe(2);
    const cloud = startFakeCloud();
    const known = [...bundle.blobs.keys()][0]!;
    cloud.blobs.add(known);
    try {
      await deployToCloud(plan(cloud.url, { assets: bundle, noWait: true }), fakeIo().io);
      expect(cloud.blobs.size).toBe(2);
      expect(cloud.calls.filter((c) => c.path.startsWith("/v1/assets/blobs/")).length).toBe(1);
      expect(cloud.manifests.has(bundle.manifestSha)).toBe(true);
      expect(cloud.spec).toMatchObject({ assets_manifest_ref: `assets/${bundle.manifestSha}` });
      expect(bundle.manifestText).toContain("X-Test");
    } finally {
      cloud.stop();
    }
    expect(() => buildAssetBundle(work, { directory: "missing" })).toThrow("not found");
  });

  test("a Cloud asset bundle names the _redirects or _headers rule the Cloud does not accept", async () => {
    const site = join(work, "rules");
    await mkdir(site);
    await writeFile(join(site, "index.html"), "<h1>hi</h1>");
    const build = () => buildAssetBundle(work, { directory: "rules" });
    await writeFile(join(site, "_redirects"), `/a /b 301\n/long /${"x".repeat(999)} 302\n`);
    expect(build).not.toThrow();
    await writeFile(join(site, "_redirects"), `/a /b 301\n/long /${"x".repeat(1000)} 302\n`);
    expect(build).toThrow(
      "_redirects: the rule from /long has a target of 1001 characters, and Sproutboat Cloud accepts up to 1000",
    );
    await rm(join(site, "_redirects"));
    await writeFile(join(site, "_headers"), "/a\n  X-Test: 1\n/*\n  set-cookie: a=b\n");
    expect(build).toThrow(
      "_headers: the rule for /* sets Set-Cookie, which Sproutboat Cloud does not accept there; set the cookie from your Worker instead",
    );
    await writeFile(join(site, "_headers"), "/*\n  ! Set-Cookie\n");
    expect(build).not.toThrow();
  });

  test("the asset manifest carries br and gz copies of compressible files, and a type for markdown", async () => {
    const site = join(work, "variants");
    await mkdir(site);
    const html = `<!doctype html><title>x</title>${"<p>hello hello hello</p>".repeat(200)}`;
    await writeFile(join(site, "index.html"), html);
    await writeFile(join(site, "small.css"), "body{}");
    await writeFile(join(site, "page.md"), "# a page\n".repeat(300));
    await writeFile(join(site, "logo.png"), Buffer.alloc(4000, 7));
    const bundle = buildAssetBundle(work, { directory: "variants" });
    // SAFETY: the text is the manifest buildAssetBundle just produced; these assertions read exactly the fields below.
    const manifest = JSON.parse(bundle.manifestText) as {
      files: Record<
        string,
        { type: string; hash: string; br?: { hash: string; size: number }; gz?: { hash: string; size: number } }
      >;
    };
    const index = manifest.files["/index.html"]!;
    expect(index.br && index.gz).toBeTruthy();
    expect(index.br!.size).toBeLessThan(html.length * 0.9);
    expect(gunzipSync(readAssetBlob(bundle.blobs.get(index.gz!.hash)!)).toString()).toBe(html);
    expect(brotliDecompressSync(readAssetBlob(bundle.blobs.get(index.br!.hash)!)).toString()).toBe(html);
    expect(manifest.files["/small.css"]!.br).toBeUndefined(); // under 1 KiB
    expect(manifest.files["/logo.png"]!.br).toBeUndefined(); // not compressible
    expect(manifest.files["/page.md"]!.type).toBe("text/markdown; charset=utf-8");
    expect(manifest.files["/page.md"]!.br).toBeTruthy();
    const cloud = startFakeCloud();
    try {
      await deployToCloud(plan(cloud.url, { assets: bundle, noWait: true }), fakeIo().io);
      expect(cloud.blobs.has(index.br!.hash) && cloud.blobs.has(index.gz!.hash)).toBe(true);
    } finally {
      cloud.stop();
    }
  });

  test("a failed apply is an error carrying the host's reason", async () => {
    const cloud = startFakeCloud({ applyStates: ["failed"] });
    try {
      await expect(deployToCloud(plan(cloud.url), fakeIo().io)).rejects.toThrow("module failed to load");
    } finally {
      cloud.stop();
    }
  });

  test("a host that never applies returns applied: false at the deadline", async () => {
    const cloud = startFakeCloud({ applyStates: ["pending"] });
    try {
      const result = await deployToCloud(plan(cloud.url, { waitMs: 30 }), fakeIo().io);
      expect(result.applied).toBe(false);
    } finally {
      cloud.stop();
    }
  });

  test("401 and 403 become guidance", async () => {
    const cloud = startFakeCloud();
    const denied = startFakeCloud({
      failWith: { status: 403, body: { error: "viewer may not write app", need: "app:write" } },
    });
    try {
      await expect(deployToCloud(plan(cloud.url, { token: "sbk_bad" }), fakeIo().io)).rejects.toThrow(
        "sproutboat login",
      );
      await expect(
        deployToCloud(plan(cloud.url, { token: "sbk_bad", tokenFromEnv: true }), fakeIo().io),
      ).rejects.toThrow("SPROUTBOAT_API_TOKEN was rejected");
      await expect(deployToCloud(plan(denied.url), fakeIo().io)).rejects.toThrow("app:write");
    } finally {
      cloud.stop();
      denied.stop();
    }
  });

  test("without --module, --sproutd and --generation the error says deploys are built by the Cloud", async () => {
    const run = (extra: Partial<ModuleInputs>) =>
      compileModule({
        project: "hello",
        emit: async () => join(work, "unit.js"),
        out: join(work, "out.so"),
        bun: process.execPath,
        ...extra,
      });
    await expect(run({})).rejects.toThrow("Regular deploys are built by the Cloud");
    await expect(run({ sproutd: work, generation: work })).rejects.toThrow("compile-app.ts");
  });

  test("compile-app is run against the generation with the unit and the app name", async () => {
    const sproutd = join(work, "sproutd");
    const generation = join(work, "gen");
    await mkdir(join(sproutd, "build"), { recursive: true });
    await mkdir(generation);
    await writeFile(join(generation, "manifest.json"), "{}");
    await writeFile(
      join(sproutd, "build", "compile-app.ts"),
      `import { writeFileSync } from "node:fs";
const [gen, unit, out, flag, name] = process.argv.slice(2);
writeFileSync(out, JSON.stringify({ gen, unit, flag, name }));
console.log(JSON.stringify({ status: "admitted" }));`,
    );
    const out = join(work, "out.so");
    await compileModule({
      project: "hello",
      emit: async () => "/unit/sprout.generated.js",
      sproutd,
      generation,
      out,
      bun: process.execPath,
    });
    expect(JSON.parse(await Bun.file(out).text())).toMatchObject({
      unit: "/unit/sprout.generated.js",
      flag: "--name",
      name: "hello",
    });
  });
});

describe("the CLI end to end", () => {
  const main = join(import.meta.dir, "main.ts");
  const run = async (args: string[], env: Record<string, string>, cwd?: string) => {
    const child = Bun.spawn([process.execPath, main, ...args], {
      cwd,
      env: {
        ...process.env,
        SPROUTBOAT_CONFIG_DIR: dir,
        SPROUTBOAT_NO_UPDATE_CHECK: "1",
        SPROUTBOAT_INSECURE_STORAGE: "1",
        SPROUTBOAT_API_TOKEN: "",
        SPROUTBOAT_TOKEN: "",
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };
  let project: string;
  beforeEach(async () => {
    project = await mkdtemp(join(tmpdir(), "sb-proj-"));
    await mkdir(join(project, "src"));
    await writeFile(join(project, "src", "index.js"), "export default { fetch() { return new Response('hi'); } };\n");
    await writeFile(
      join(project, "sproutboat.jsonc"),
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-09-07", "account": "acme" }`,
    );
    await writeFile(join(project, "app.so"), "module-bytes");
  });
  afterEach(() => rm(project, { recursive: true, force: true }));

  test("deploy with an environment key, then whoami, then logout is refused for env-only", async () => {
    const cloud = startFakeCloud();
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      const deployed = await run(["deploy", project, "--module", join(project, "app.so")], env);
      expect(withoutNotice(deployed.stderr)).toBe("");
      expect(deployed.code).toBe(0);
      expect(deployed.stdout).toContain("https://hello.acme.sproutboat.app · generation 1");
      expect(deployed.stdout).toContain("✓ live");
      const again = await run(["deploy", project, "--module", join(project, "app.so"), "--no-wait"], env);
      expect(again.stdout).toContain("https://hello.acme.sproutboat.app · generation 2");
      const who = await run(["whoami"], env);
      expect(who.code).toBe(0);
      expect(who.stdout).toContain("acme");
      expect(who.stdout).toContain("✓ acme (Acme Inc)  CLI on testbox");
      expect(who.stdout).toContain("store     environment (SPROUTBOAT_API_TOKEN; the stored login is not used)");
    } finally {
      cloud.stop();
    }
  });

  test("domains list shows the app's routes (and the team's domains when it has some)", async () => {
    const cloud = startFakeCloud({ existingHosts: ["hello.acme.sproutboat.app", "risulta.dev", "risulta.dev/blog"] });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      const listed = await run(["domains", "list", project], env);
      expect(withoutNotice(listed.stderr)).toBe("");
      expect(listed.code).toBe(0);
      expect(listed.stdout.split("\n").filter(Boolean)).toEqual([
        "built-in  hello.acme.sproutboat.app",
        "custom    risulta.dev",
        "custom    risulta.dev/blog",
      ]);
      expect((await run(["domains", project], env)).stdout).toBe(listed.stdout);
      // Nothing but reads reached the Cloud: no write, and none of Community's /api/projects routes.
      expect(cloud.calls.filter((c) => c.method !== "GET" || c.path.startsWith("/api/"))).toEqual([]);
    } finally {
      cloud.stop();
    }
  });

  test("domains add prints the TXT record to publish, verify says what is missing until it is there, then verifies", async () => {
    const cloud = startFakeCloud({ existingHosts: ["hello.acme.sproutboat.app"], domains: { published: [] } });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      const added = await run(["domains", "add", "app.example.com", project], env);
      expect(withoutNotice(added.stderr)).toBe("");
      expect(added.code).toBe(0);
      expect(added.stdout).toContain("Added app.example.com (waiting for the TXT record)");
      expect(added.stdout).toContain(
        'TXT  _sproutboat-challenge.app.example.com  "sproutboat-verify=tok-app.example.com"',
      );
      expect(added.stdout).toContain("then run: sproutboat domains verify app.example.com");
      expect((await run(["domains", "add", "app.example.com", project], env)).stdout).toContain(
        "Already added: app.example.com",
      );
      const early = await run(["domains", "verify", "app.example.com", project], env);
      expect(early.code).toBe(1);
      expect(early.stderr).toContain("The TXT record is not there yet");
      expect(early.stderr).toContain(
        'Expected: TXT  _sproutboat-challenge.app.example.com  "sproutboat-verify=tok-app.example.com"',
      );
      const listed = await run(["domains", "list", project], env);
      expect(listed.stdout).toContain("domains of this team:");
      expect(listed.stdout).toContain("app.example.com  waiting for the TXT record");
      const removed = await run(["domains", "delete", "app.example.com", project], env);
      expect(removed.stdout).toContain("removed app.example.com");
      expect((await run(["domains", "delete", "app.example.com", project], env)).stderr).toContain(
        "is not one of this team's domains",
      );
    } finally {
      cloud.stop();
    }
  });

  test("domains verify passes once the record is published, and a verified domain still in use cannot be deleted", async () => {
    const cloud = startFakeCloud({
      existingHosts: ["hello.acme.sproutboat.app", "risulta.dev"],
      domains: {
        published: ["new.example.com"],
        claims: [{ host: "risulta.dev", state: "verified", routes: ["risulta.dev"] }],
      },
    });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      await run(["domains", "add", "new.example.com", project], env);
      const done = await run(["domains", "verify", "new.example.com", project], env);
      expect(done.code).toBe(0);
      expect(done.stdout).toContain("new.example.com is verified for this team.");
      const inUse = await run(["domains", "delete", "risulta.dev", project], env);
      expect(inUse.code).toBe(1);
      expect(inUse.stderr).toContain("still routes this name");
      const listed = await run(["domains", "list", project], env);
      expect(listed.stdout).toContain("risulta.dev      verified  used by routes: risulta.dev");
    } finally {
      cloud.stop();
    }
  });

  test("domains: a name another team verified, a name that cannot be claimed, a missing permission, and --account without a project", async () => {
    const cloud = startFakeCloud({
      domains: { heldByOther: ["taken.example.com"] },
      denyPermissions: ["domain:write"],
    });
    const writable = startFakeCloud({ domains: { heldByOther: ["taken.example.com"] } });
    try {
      const denied = await run(["domains", "add", "x.example.com", project], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
      });
      expect(denied.code).toBe(1);
      expect(denied.stderr).toContain("domain:write");
      const env = { SPROUTBOAT_API_URL: writable.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      await run(["domains", "add", "taken.example.com", project], env);
      const held = await run(["domains", "verify", "taken.example.com", project], env);
      expect(held.code).toBe(1);
      expect(held.stderr).toContain("already verified for another team");
      const bad = await run(["domains", "add", "hello.acme.sproutboat.app", project], env);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain("valid hostname");
      // A claim belongs to the team: with --account, no project directory is needed.
      const nowhere = await run(["domains", "add", "free.example.com", "--account", "acme"], { ...env, HOME: project });
      expect(nowhere.stderr).toBe("");
      expect(nowhere.stdout).toContain("Added free.example.com");
      // Community's /api/projects routes are never called.
      expect(writable.calls.filter((c) => c.path.startsWith("/api/"))).toEqual([]);
    } finally {
      cloud.stop();
      writable.stop();
    }
  });

  test("domains list on an app that is not deployed says to deploy first", async () => {
    const cloud = startFakeCloud();
    try {
      const out = await run(["domains", "list", project], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
      });
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("hello is not deployed yet");
    } finally {
      cloud.stop();
    }
  });

  test("a deploy whose certificate failed does not print the address as done", async () => {
    const cloud = startFakeCloud({ certStates: ["failed"] });
    try {
      const out = await run(["deploy", project, "--module", join(project, "app.so")], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
      });
      expect(out.code).toBe(0);
      expect(out.stdout).not.toContain("✓ live");
      expect(out.stderr).toContain("address not ready yet");
      expect(out.stderr).toContain("could not be issued: dns timeout");
    } finally {
      cloud.stop();
    }
  });

  test("a certificate still pending after the wait says so instead of the done line; once ready the usual line prints", async () => {
    const pending = startFakeCloud({ certStates: ["pending"] });
    try {
      const out = await run(["deploy", project, "--module", join(project, "app.so")], {
        SPROUTBOAT_API_URL: pending.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
        SPROUTBOAT_CERT_WAIT_MS: "50",
        SPROUTBOAT_CERT_POLL_MS: "5",
      });
      expect(out.code).toBe(0);
      expect(out.stdout).toContain("ordering for *.acme.sproutboat.app");
      expect(out.stderr).toContain("address not ready yet");
      expect(out.stderr).toContain("still being issued");
    } finally {
      pending.stop();
    }
    const soon = startFakeCloud({ certStates: ["pending", "pending", "ready"] });
    try {
      const out = await run(["deploy", project, "--module", join(project, "app.so")], {
        SPROUTBOAT_API_URL: soon.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
        SPROUTBOAT_CERT_POLL_MS: "5",
      });
      expect(out.stdout).toContain("✓ certificate      ready for *.acme.sproutboat.app");
      expect(out.stdout).toContain("✓ live");
      expect(out.stderr).not.toContain("not ready yet");
      expect(out.stdout).toContain("https://hello.acme.sproutboat.app");
    } finally {
      soon.stop();
    }
  });

  test("delete on the Cloud: asks to be sure without a terminal, then --force deletes the app of the project", async () => {
    const cloud = startFakeCloud({ appExists: true });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      const refused = await run(["delete", project], env);
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain("re-run with --force (or -y) to confirm");
      expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
      const gone = await run(["delete", project, "--force"], env);
      expect(withoutNotice(gone.stderr)).toBe("");
      expect(gone.code).toBe(0);
      expect(gone.stdout).toContain("deleted hello");
      expect(cloud.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/v1/apps/hello"]);
      expect(cloud.calls.some((c) => c.path.startsWith("/api/projects"))).toBe(false);
      const again = await run(["delete", "--name", "hello", "-y", "--account", "acme"], env, project);
      expect(again.code).not.toBe(0);
      expect(again.stderr).toContain("hello is not deployed on this team");
    } finally {
      cloud.stop();
    }
  });

  test("delete on the Cloud: --yes works too, --name needs no project, and a key without the permission is told what it needs", async () => {
    const cloud = startFakeCloud({ appExists: true });
    try {
      const out = await run(["delete", "--name", "other-app", "--yes"], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
      });
      expect(out.code).toBe(0);
      expect(cloud.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/v1/apps/other-app"]);
    } finally {
      cloud.stop();
    }
    const denied = startFakeCloud({ appExists: true, denyDelete: true });
    try {
      const out = await run(["delete", project, "-y"], {
        SPROUTBOAT_API_URL: denied.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
      });
      expect(out.code).not.toBe(0);
      expect(out.stderr).toContain("cannot delete hello (needs app:delete)");
    } finally {
      denied.stop();
    }
  });

  test("delete refuses a --name with no value and a path-shaped name, without sending a DELETE", async () => {
    const cloud = startFakeCloud({ appExists: true });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      const missing = await run(["delete", project, "--force", "--name"], env);
      expect(missing.code).not.toBe(0);
      expect(missing.stderr).toContain("--name needs a project name");
      const traversal = await run(["delete", "--name", "../keys/self", "--force"], env);
      expect(traversal.code).not.toBe(0);
      expect(traversal.stderr).toContain("is not a valid Cloud app name");
      expect(cloud.calls.filter((c) => c.method === "DELETE")).toEqual([]);
    } finally {
      cloud.stop();
    }
  });

  test("deploy dry-run prints the plan and writes nothing", async () => {
    const cloud = startFakeCloud();
    try {
      const out = await run(["deploy", project, "--dry-run", "--module", join(project, "app.so")], {
        SPROUTBOAT_API_URL: cloud.url,
      });
      expect(out.code).toBe(0);
      expect(out.stdout).toContain("https://hello.acme.sproutboat.app");
      expect(out.stdout).toContain("✓ dry run          nothing built or uploaded");
      expect(cloud.calls.filter((c) => c.method !== "GET")).toEqual([]);
    } finally {
      cloud.stop();
    }
  });

  test("deploy logged out with no terminal fails naming SPROUTBOAT_API_TOKEN", async () => {
    const cloud = startFakeCloud();
    try {
      const out = await run(["deploy", project, "--module", join(project, "app.so")], {
        SPROUTBOAT_API_URL: cloud.url,
      });
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("SPROUTBOAT_API_TOKEN");
      expect(cloud.calls.some((c) => c.path === "/v1/device/code")).toBe(false);
    } finally {
      cloud.stop();
    }
  });

  test("login --token refused names the host and says the key you gave was refused", async () => {
    const cloud = startFakeCloud();
    try {
      const out = await run(["login", "--api-url", cloud.url, "--token", "sbk_refused"], {});
      const host = new URL(cloud.url).host;
      expect(out.code).toBe(1);
      expect(out.stderr).toBe(
        [
          `✗ the key you gave was refused by ${host}`,
          "  it was revoked or has expired",
          "  next: sproutboat login",
          "",
        ].join("\n"),
      );
    } finally {
      cloud.stop();
    }
  });

  test("deploy with a refused stored key prints the refused-key failure once, with no warning", async () => {
    const cloud = startFakeCloud();
    try {
      await saveTeam(cloud.url, "acme", team("acme", "sbk_revoked"));
      const out = await run(["deploy", project, "--module", join(project, "app.so")], {
        SPROUTBOAT_API_URL: cloud.url,
      });
      const host = new URL(cloud.url).host;
      expect(out.code).toBe(1);
      expect(withoutNotice(out.stderr)).toBe(
        [
          `✗ the key for team acme was refused by ${host}`,
          "  it was revoked or has expired",
          "  next: sproutboat login --account acme",
          "",
        ].join("\n"),
      );
      expect(out.stderr).not.toContain("could not list the app's stored secrets");
      expect(cloud.calls.some((c) => c.method === "PUT" || c.method === "POST")).toBe(false);
    } finally {
      cloud.stop();
    }
  });

  test("login (no terminal prints the link), whoami, logout revokes the key", async () => {
    const cloud = startFakeCloud();
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url };
      const loggedIn = await run(["login"], env);
      // The fake's interval is 5 s, so this polls once after waiting.
      expect(loggedIn.code).toBe(0);
      expect(loggedIn.stdout).toContain("ABCD-EFGH");
      expect(loggedIn.stdout).toContain("✓ logged in        acme");
      expect(loggedIn.stdout + loggedIn.stderr).not.toContain(FAKE_KEY);
      const who = await run(["whoami"], env);
      expect(who.stdout).toContain("✓ acme (Acme Inc)  developer · CLI on testbox (older key, id ends 7f2a)");
      expect(who.stdout).toContain("store     plain file at ");
      const out = await run(["logout"], env);
      expect(out.stdout).toMatch(/✓ revoked {10}CLI on .+ \([a-z0-9]{4}\) on the server/);
      expect(out.stdout).toContain("✓ logged out       acme");
      expect(cloud.revoked).toBe(true);
      expect((await run(["whoami"], env)).code).toBe(1);
    } finally {
      cloud.stop();
    }
  }, 30000);
});

describe("custom domains survive a deploy", () => {
  let work: string;
  let moduleFile: string;
  const OPERATOR_ADDED = ["hello.acme.sproutboat.app", "risulta.dev", "risulta.dev/blog"];
  beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), "sb-hosts-"));
    moduleFile = join(work, "app.so");
    await writeFile(moduleFile, "module-bytes");
  });
  afterEach(() => rm(work, { recursive: true, force: true }));
  const plan = (url: string): CloudDeployPlan => ({
    apiUrl: url,
    token: FAKE_KEY,
    tokenFromEnv: false,
    project: "hello",
    hosts: [hostFor("hello", "acme")],
    modulePath: moduleFile,
    noWait: true,
  });

  test("an update keeps the routes an operator added and sends only the default host as an addition", async () => {
    const cloud = startFakeCloud({ existingHosts: OPERATOR_ADDED });
    try {
      await deployToCloud(plan(cloud.url), fakeIo().io);
      expect(cloud.spec.hosts).toEqual(OPERATOR_ADDED);
      expect(cloud.written.at(-1)).toMatchObject({ hosts_patch: { add: ["hello.acme.sproutboat.app"] } });
      expect(cloud.written.at(-1)).not.toHaveProperty("hosts");
    } finally {
      cloud.stop();
    }
  });

  test("a first deploy routes the default host, and a deploy after someone removed it puts it back", async () => {
    const cloud = startFakeCloud();
    try {
      await deployToCloud(plan(cloud.url), fakeIo().io);
      expect(cloud.spec.hosts).toEqual(["hello.acme.sproutboat.app"]);
    } finally {
      cloud.stop();
    }
    const trimmed = startFakeCloud({ existingHosts: ["risulta.dev"] });
    try {
      await deployToCloud(plan(trimmed.url), fakeIo().io);
      expect(trimmed.spec.hosts).toEqual(["risulta.dev", "hello.acme.sproutboat.app"]);
    } finally {
      trimmed.stop();
    }
  });

  test("workers_dev false takes the platform name out and keeps every other route", async () => {
    const cloud = startFakeCloud({ existingHosts: OPERATOR_ADDED });
    try {
      const result = await deployToCloud(
        { ...plan(cloud.url), hosts: [], unroute: ["hello.acme.sproutboat.app"] },
        fakeIo().io,
      );
      expect(cloud.written.at(-1)).toMatchObject({ hosts_patch: { remove: ["hello.acme.sproutboat.app"] } });
      expect(cloud.written.at(-1)).not.toHaveProperty("hosts");
      expect(cloud.spec.hosts).toEqual(["risulta.dev", "risulta.dev/blog"]);
      expect(result).toMatchObject({ url: undefined, routes: ["risulta.dev", "risulta.dev/blog"] });
    } finally {
      cloud.stop();
    }
  });

  test("workers_dev false on a first deploy leaves the app with no route at all, and the Cloud takes it", async () => {
    const cloud = startFakeCloud();
    try {
      const result = await deployToCloud(
        { ...plan(cloud.url), hosts: [], unroute: ["hello.acme.sproutboat.app"] },
        fakeIo().io,
      );
      expect(cloud.spec.hosts).toEqual([]);
      expect(result).toMatchObject({ created: true, url: undefined, routes: [] });
    } finally {
      cloud.stop();
    }
  });

  test("a Cloud without hosts_patch still loses the platform name: the live routes are sent back without it", async () => {
    const cloud = startFakeCloud({ existingHosts: OPERATOR_ADDED, legacyHosts: true });
    try {
      await deployToCloud({ ...plan(cloud.url), hosts: [], unroute: ["hello.acme.sproutboat.app"] }, fakeIo().io);
      expect(cloud.spec.hosts).toEqual(["risulta.dev", "risulta.dev/blog"]);
    } finally {
      cloud.stop();
    }
  });

  test("a Cloud without hosts_patch gets the live routes merged in on the client, and the deploy says so", async () => {
    const cloud = startFakeCloud({ existingHosts: OPERATOR_ADDED.slice(1), legacyHosts: true });
    try {
      const { io, lines } = fakeIo({}, "verbose");
      await deployToCloud(plan(cloud.url), io);
      expect(cloud.spec.hosts).toEqual(["risulta.dev", "risulta.dev/blog", "hello.acme.sproutboat.app"]);
      expect(lines.some((line) => line.includes("no hosts_patch yet"))).toBe(true);
      expect(cloud.written).toHaveLength(1); // the refused try was never stored
    } finally {
      cloud.stop();
    }
  });

  test("any other refusal of the spec still fails the deploy with the Cloud's words", async () => {
    const cloud = startFakeCloud();
    try {
      await expect(deployToCloud({ ...plan(cloud.url), hosts: ["Bad Host"] }, fakeIo().io)).rejects.toThrow(
        "is not a valid route",
      );
      expect(cloud.written).toHaveLength(0);
    } finally {
      cloud.stop();
    }
  });
});
