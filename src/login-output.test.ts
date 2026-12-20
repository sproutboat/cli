import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudError, deviceLogin, loginAndStore, type CloudIo } from "./cloud";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import { formatFailure } from "./failure";
import {
  formatLoginApproved,
  formatLoginComplete,
  formatLoginIntro,
  formatLoginWait,
  formatLogout,
  formatWarning,
  loginDeniedFailure,
  loginExpiredFailure,
} from "./login-output";

const plain = { color: false };
const pending = { status: 400, body: { error: "authorization_pending" } };
const approved = {
  status: 200,
  body: {
    access_token: FAKE_KEY,
    key_id: "key_1",
    key_name: "CLI on testbox",
    organization: { id: "org_1", slug: "acme", name: "Acme Inc" },
    role: "developer",
  },
};

let configDir: string;
beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "sb-login-output-"));
  process.env.SPROUTBOAT_CONFIG_DIR = configDir;
  process.env.SPROUTBOAT_INSECURE_STORAGE = "1";
});
afterEach(async () => {
  delete process.env.SPROUTBOAT_CONFIG_DIR;
  delete process.env.SPROUTBOAT_INSECURE_STORAGE;
  await rm(configDir, { recursive: true, force: true });
});

function flowIo(overrides: Partial<CloudIo> = {}) {
  const state = { clock: 0 };
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const io: CloudIo = {
    log: (line) => void out.push(line),
    warn: (line) => void err.push(line),
    interactive: false,
    openUrl: () => true,
    sleep: async (ms) => {
      sleeps.push(ms);
      state.clock += ms;
    },
    choose: async (_question, choices) => choices[0]!,
    color: false,
    ...overrides,
  };
  return { io, state, out, err, sleeps };
}

describe("login formatters", () => {
  test("browser intro prints the link and code once, with the code bold", () => {
    const lines = formatLoginIntro(
      { link: "https://dash.sproutboat.com/device?code=ABCD-EFGH", code: "ABCD-EFGH", opened: true },
      plain,
    );
    expect(lines).toEqual([
      { stream: "out", text: "… opening your browser" },
      { stream: "out", text: "  https://dash.sproutboat.com/device?code=ABCD-EFGH" },
      {
        stream: "out",
        text: "  code      ABCD-EFGH   check that the browser shows the same code",
      },
    ]);
    const coloured = formatLoginIntro(
      { link: "https://dash.sproutboat.com/device?code=ABCD-EFGH", code: "ABCD-EFGH", opened: true },
      { color: true },
    );
    expect(coloured[2]!.text).toBe(
      "  code      \x1b[1mABCD-EFGH\x1b[0m   \x1b[2mcheck that the browser shows the same code\x1b[0m",
    );
  });

  test("headless intro warns on stderr and still prints the link and code", () => {
    const lines = formatLoginIntro(
      { link: "https://dash.sproutboat.com/device?code=ABCD-EFGH", code: "ABCD-EFGH", opened: false },
      { color: true },
    );
    expect(lines[0]).toEqual({ stream: "err", text: "\x1b[33m!\x1b[0m could not open a browser here" });
    expect(lines[1]).toEqual({ stream: "out", text: "  open this link on any device where you are signed in:" });
    expect(lines[2]).toEqual({ stream: "out", text: "  https://dash.sproutboat.com/device?code=ABCD-EFGH" });
    expect(lines[3]!.text).toContain("\x1b[1mABCD-EFGH\x1b[0m");
    expect(lines[3]!.text).toContain("check that the page shows the same code");
  });

  test("the wait line shows elapsed seconds and drops the hint on the final line", () => {
    expect(formatLoginWait(0, plain)).toBe("… waiting for approval  0 s  (the code works for 5 min, ctrl-c cancels)");
    expect(formatLoginWait(10_000, plain)).toBe(
      "… waiting for approval  10 s  (the code works for 5 min, ctrl-c cancels)",
    );
    expect(formatLoginWait(20_000, plain)).toBe(
      "… waiting for approval  20 s  (the code works for 5 min, ctrl-c cancels)",
    );
    expect(formatLoginWait(300_000, plain, { hint: false })).toBe("… waiting for approval  300 s");
    expect(formatLoginWait(20_000, { color: true })).toBe(
      "\x1b[2m… waiting for approval  20 s  (the code works for 5 min, ctrl-c cancels)\x1b[0m",
    );
  });

  test("approved, saved, key and logged in use the status-line marks and colours", () => {
    expect(formatLoginApproved({ email: "robin@example.test", role: "developer", slug: "acme" }, plain)).toEqual({
      stream: "out",
      text: "✓ approved         robin@example.test, as developer on acme",
    });
    expect(formatLoginApproved({ role: "developer", slug: "acme" }, plain).text).toBe(
      "✓ approved         developer on acme",
    );
    expect(
      formatLoginApproved({ email: "robin@example.test", role: "developer", slug: "acme" }, { color: true }).text,
    ).toBe("\x1b[92m✓\x1b[0m approved         \x1b[2mrobin@example.test, as developer on acme\x1b[0m");
    expect(formatLoginComplete({ slug: "acme", keyName: "CLI on testbox" }, plain)).toEqual([
      { stream: "out", text: "✓ saved            the key for acme" },
      { stream: "out", text: "  key       CLI on testbox" },
      { stream: "out", text: "✓ logged in        acme" },
      { stream: "out", text: "  next: sproutboat whoami" },
    ]);
    expect(
      formatLoginComplete({ slug: "acme", keyName: "CLI on testbox", nextAccount: "side" }, plain).slice(-1),
    ).toEqual([{ stream: "err", text: "  next: sproutboat login --account side" }]);
    expect(formatLoginComplete({ slug: "acme", keyName: "CLI on testbox" }, { color: true })[2]!.text).toBe(
      "\x1b[92m✓\x1b[0m logged in        \x1b[2macme\x1b[0m",
    );
    expect(
      formatLoginComplete(
        {
          slug: "acme",
          keyName: "CLI on testbox",
          savedValue: "macOS keychain: sproutboat-cli / dash.sproutboat.com/acme",
        },
        plain,
      )[0],
    ).toEqual({
      stream: "out",
      text: "✓ saved            macOS keychain: sproutboat-cli / dash.sproutboat.com/acme",
    });
    expect(
      formatLoginComplete({ slug: "acme", keyName: "CLI on testbox", savedValue: "plain file" }, plain)[0],
    ).toEqual({ stream: "out", text: "✓ saved            plain file" });
  });

  test("warnings carry the amber mark and failure shapes match the shared form", () => {
    expect(formatWarning("careful", plain)).toEqual({ stream: "err", text: "! careful" });
    expect(formatWarning("careful", { color: true })).toEqual({
      stream: "err",
      text: "\x1b[33m!\x1b[0m careful",
    });
    expect(formatFailure(loginExpiredFailure(), plain)).toEqual([
      "✗ the login code expired before it was approved",
      "  next: sproutboat login",
    ]);
    expect(formatFailure(loginDeniedFailure(), plain)).toEqual([
      "✗ the login was denied in the browser",
      "  nothing was saved",
    ]);
  });
});

describe("logout formatter", () => {
  test("says each step: revoked, removed, logged out", () => {
    expect(
      formatLogout(
        {
          slug: "acme",
          host: "dash.sproutboat.com",
          keyName: "CLI on macbook-air.local (2026-12-15, 4k7f)",
          server: "revoked",
          remaining: [],
        },
        plain,
      ),
    ).toEqual([
      {
        stream: "out",
        text: "✓ revoked          CLI on macbook-air.local (2026-12-15, 4k7f) on the server",
      },
      { stream: "out", text: "✓ removed          the key from this machine" },
      { stream: "out", text: "✓ logged out       acme" },
    ]);
  });

  test("an unreachable server is a warning on stderr with a next step, and logout still removes the key", () => {
    const view = {
      slug: "acme",
      host: "dash.sproutboat.com",
      keyName: "CLI on testbox",
      server: "unreachable" as const,
      remaining: [],
    };
    const lines = formatLogout(view, plain);
    expect(lines).toEqual([
      { stream: "err", text: "! could not reach dash.sproutboat.com, so the key may still work" },
      { stream: "err", text: "  next: delete it under Settings, API keys on dash.sproutboat.com" },
      { stream: "out", text: "✓ removed          the key from this machine" },
      { stream: "out", text: "✓ logged out       acme" },
    ]);
    expect(formatLogout(view, { color: true })[0].text).toBe(
      "\x1b[33m!\x1b[0m could not reach dash.sproutboat.com, so the key may still work",
    );
  });

  test("names the other teams and the environment key", () => {
    const lines = formatLogout(
      {
        slug: "acme",
        host: "dash.sproutboat.com",
        keyName: "CLI on testbox",
        server: "already-gone",
        remaining: ["side"],
        envToken: true,
      },
      { color: true },
    );
    expect(lines.map((line) => line.text)).toEqual([
      "\x1b[92m✓\x1b[0m revoked          \x1b[2mthe key was already revoked on the server\x1b[0m",
      "\x1b[92m✓\x1b[0m removed          \x1b[2mthe key from this machine\x1b[0m",
      "\x1b[92m✓\x1b[0m logged out       \x1b[2macme\x1b[0m",
      "  still logged in to side: sproutboat logout --account side",
      "\x1b[2m  SPROUTBOAT_API_TOKEN is set in this shell and still applies\x1b[0m",
    ]);
  });
});

describe("the fake device flow", () => {
  const options = (url: string, io: CloudIo) => ({ apiUrl: url, io, hostname: "testbox", os: "linux x64" });

  test("prints the link and code once, bolds the code and marks the approval logged in", async () => {
    const cloud = startFakeCloud();
    const opened: string[] = [];
    const flow = flowIo({
      interactive: true,
      color: true,
      openUrl: (url) => (opened.push(url), true),
    });
    try {
      const done = await deviceLogin({ ...options(cloud.url, flow.io), now: () => flow.state.clock });
      expect(done.slug).toBe("acme");
      expect(opened).toEqual([`${cloud.url}/device?code=ABCD-EFGH`]);
      expect(flow.out.filter((line) => line === `  ${cloud.url}/device?code=ABCD-EFGH`)).toHaveLength(1);
      const codeLines = flow.out.filter((line) => line.includes("  code      "));
      expect(codeLines).toHaveLength(1);
      expect(codeLines[0]!.match(/ABCD-EFGH/g)).toHaveLength(1);
      expect(codeLines[0]).toContain("\x1b[1mABCD-EFGH\x1b[0m");
      expect(flow.out).toContain(
        "\x1b[92m✓\x1b[0m approved         \x1b[2mrobin@example.test, as developer on acme\x1b[0m",
      );
      expect(flow.err).toEqual([]);
    } finally {
      cloud.stop();
    }
  });

  test("headless mode warns with amber ! and opens no browser", async () => {
    const cloud = startFakeCloud();
    let opened = 0;
    const flow = flowIo({ interactive: false, openUrl: () => (opened++, true), color: true });
    try {
      await deviceLogin({ ...options(cloud.url, flow.io), now: () => flow.state.clock });
      expect(opened).toBe(0);
      expect(flow.err).toEqual(["\x1b[33m!\x1b[0m could not open a browser here"]);
      expect(flow.out.filter((line) => line.includes("  code      "))).toHaveLength(1);
    } finally {
      cloud.stop();
    }
  });

  test("updates the elapsed wait line every 10 s with an injected clock and sleep", async () => {
    const cloud = startFakeCloud({ tokenReplies: [pending, pending, pending, pending, approved] });
    const flow = flowIo();
    try {
      await deviceLogin({ ...options(cloud.url, flow.io), now: () => flow.state.clock });
      const waits = flow.out.filter((line) => line.startsWith("… waiting for approval"));
      expect(waits).toEqual([
        "… waiting for approval  0 s  (the code works for 5 min, ctrl-c cancels)",
        "… waiting for approval  10 s  (the code works for 5 min, ctrl-c cancels)",
        "… waiting for approval  20 s  (the code works for 5 min, ctrl-c cancels)",
      ]);
      expect(flow.state.clock).toBe(25_000);
      expect(flow.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(25_000);
    } finally {
      cloud.stop();
    }
  });

  test("on a terminal the wait line is redrawn in place and cleared before the approval", async () => {
    const cloud = startFakeCloud({ tokenReplies: [pending, approved] });
    const redraws: string[] = [];
    let cleared = 0;
    const flow = flowIo({
      redraw: (line) => void redraws.push(line),
      clearRedraw: () => void cleared++,
    });
    try {
      await deviceLogin({ ...options(cloud.url, flow.io), now: () => flow.state.clock });
      expect(redraws).toEqual([
        "… waiting for approval  0 s  (the code works for 5 min, ctrl-c cancels)",
        "… waiting for approval  10 s  (the code works for 5 min, ctrl-c cancels)",
      ]);
      expect(cleared).toBeGreaterThanOrEqual(1);
      expect(flow.out.some((line) => line.startsWith("… waiting for approval"))).toBe(false);
    } finally {
      cloud.stop();
    }
  });

  test("caps the wait at 5 minutes and fails with the shared expired shape", async () => {
    const cloud = startFakeCloud({ tokenReplies: [pending] });
    const flow = flowIo();
    let caught: unknown;
    try {
      await deviceLogin({ ...options(cloud.url, flow.io), now: () => flow.state.clock });
    } catch (error) {
      caught = error;
    }
    try {
      expect(caught).toBeInstanceOf(CloudError);
      if (!(caught instanceof CloudError)) throw caught;
      const failure = caught.failure;
      expect(failure).toEqual(loginExpiredFailure());
      expect(formatFailure(failure!, plain)).toEqual([
        "✗ the login code expired before it was approved",
        "  next: sproutboat login",
      ]);
      expect(cloud.tokenPolls).toBe(60);
      expect(flow.state.clock).toBe(300_000);
      const waits = flow.out.filter((line) => line.startsWith("… waiting for approval"));
      expect(waits[0]).toBe("… waiting for approval  0 s  (the code works for 5 min, ctrl-c cancels)");
      expect(waits.at(-1)).toBe("… waiting for approval  300 s");
      expect(waits.filter((line) => line.includes("  10 s  "))).toHaveLength(1);
      expect(flow.out.join("\n")).not.toContain("AbortError");
    } finally {
      cloud.stop();
    }
  });

  test("a wrong team warning has the amber ! mark and names the next command", async () => {
    const cloud = startFakeCloud();
    const flow = flowIo({ color: true, interactive: true });
    try {
      const done = await loginAndStore({
        ...options(cloud.url, flow.io),
        account: "side",
        now: () => flow.state.clock,
      });
      expect(done.slug).toBe("acme");
      expect(flow.err).toEqual(["\x1b[33m!\x1b[0m you asked for the team side but approved acme"]);
      const complete = formatLoginComplete({ slug: done.slug, keyName: done.keyName, nextAccount: "side" }, plain);
      expect(complete).toContainEqual({ stream: "out", text: "✓ logged in        acme" });
      expect(complete).toContainEqual({ stream: "err", text: "  next: sproutboat login --account side" });
    } finally {
      cloud.stop();
    }
  });
});

describe("logout through the CLI", () => {
  const MAIN = join(import.meta.dir, "main.ts");

  async function seedLogin(apiUrl: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "sb-logout-cli-"));
    await mkdir(join(dir, "sproutboat"), { recursive: true });
    await writeFile(
      join(dir, "sproutboat", "logins.json"),
      JSON.stringify({
        version: 2,
        activeProfile: "default",
        profiles: {
          default: {
            endpoint: apiUrl,
            kind: "cloud",
            team: "acme",
            store: "file",
            teams: {
              acme: {
                token: FAKE_KEY,
                id: "org_acme",
                name: "Acme Inc",
                role: "developer",
                keyId: "key_7f2a",
                keyName: "CLI on testbox",
                store: "file",
              },
            },
          },
        },
      }),
    );
    return dir;
  }

  async function cliLogout(
    configDirPath: string,
    apiUrl: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const env = { ...process.env };
    for (const name of ["SPROUTBOAT_API_TOKEN", "SPROUTBOAT_TOKEN", "SPROUTBOAT_PROFILE", "SPROUTBOAT_ACCOUNT"])
      delete env[name];
    const child = Bun.spawn([process.execPath, MAIN, "logout", "--api-url", apiUrl], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...env,
        SPROUTBOAT_CONFIG_DIR: configDirPath,
        SPROUTBOAT_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
        CI: "",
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

  test("prints the three steps on stdout and revokes the key", async () => {
    const cloud = startFakeCloud();
    const dir = await seedLogin(cloud.url);
    try {
      const out = await cliLogout(dir, cloud.url);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain("✓ revoked          CLI on testbox (older key, id ends 7f2a) on the server");
      expect(out.stdout).toContain("✓ removed          the key from the plain file");
      expect(out.stdout).toContain("✓ logged out       acme");
      expect(out.stderr).toBe("");
      expect(cloud.revoked).toBe(true);
    } finally {
      cloud.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unreachable server prints the warning on stderr and still logs out locally", async () => {
    const dir = await seedLogin("http://127.0.0.1:1");
    try {
      const out = await cliLogout(dir, "http://127.0.0.1:1");
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("! could not reach 127.0.0.1:1, so the key may still work");
      expect(out.stderr).toContain("  next: delete it under Settings, API keys on 127.0.0.1:1");
      expect(out.stdout).toContain("✓ removed          the key from the plain file");
      expect(out.stdout).toContain("✓ logged out       acme");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
