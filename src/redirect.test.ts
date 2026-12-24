import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EndpointRedirectError, revokeKey } from "./cloud";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import { fakeLogin } from "./fake-login";
import { fetchMulti, RedirectRefusedError } from "./multi-fetch";

const MAIN = join(import.meta.dir, "main.ts");
const SECRET_VALUE = "fake-secret-value-NOT-REAL";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** Another server, which records every request that reaches it and answers 200. */
function startSink() {
  const seen: { method: string; path: string; body: string }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      seen.push({ method: request.method, path: new URL(request.url).pathname, body: await request.text() });
      return Response.json({});
    },
  });
  return { seen, origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** Forwards to `upstream`, except the requests `redirect` picks, which get that status pointing at `location`. */
function startRedirector(
  upstream: string,
  redirect: (method: string, path: string) => number | undefined,
  location: string,
  calls: string[] = [],
) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      calls.push(`${request.method} ${url.pathname}`);
      const status = redirect(request.method, url.pathname);
      if (status !== undefined) return new Response(null, { status, headers: { location } });
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
      const answer = await fetch(`${upstream}${url.pathname}${url.search}`, {
        method: request.method,
        headers: request.headers,
        body,
        redirect: "manual",
      });
      const headers = new Headers(answer.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(await answer.arrayBuffer(), { status: answer.status, headers });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe("fetchMulti refuses every redirect", () => {
  const STATUSES = [300, 301, 302, 303, 307, 308];

  test("for every method and status nothing reaches the target, and the error names its origin only", async () => {
    const sink = startSink();
    const location = `${sink.origin.replace("http://", "http://user:pass@")}/collect?token=abc#frag`;
    const origin = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) =>
        new Response(null, { status: Number(new URL(request.url).searchParams.get("s")), headers: { location } }),
    });
    try {
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"])
        for (const status of STATUSES) {
          const body = method === "GET" || method === "HEAD" ? undefined : JSON.stringify({ value: SECRET_VALUE });
          let caught: unknown;
          try {
            await fetchMulti(`http://127.0.0.1:${origin.port}/v1/x?s=${status}`, { method, body });
          } catch (error) {
            caught = error;
          }
          if (!(caught instanceof RedirectRefusedError))
            throw new Error(`expected a refused redirect, got ${String(caught)}`);
          const error = caught;
          expect(error.status).toBe(status);
          expect(error.location).toBe(sink.origin);
          expect(error.message).toContain(`redirect (HTTP ${status}) to ${sink.origin}.`);
          expect(error.message).not.toMatch(/user|pass|token=|collect|frag/);
        }
      expect(sink.seen).toEqual([]);
    } finally {
      origin.stop(true);
      sink.stop();
    }
  });

  test("a redirect from a name is refused at the first address, not walked past to the next one", async () => {
    const sink = startSink();
    const origin = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 307, headers: { location: `${sink.origin}/` } }),
    });
    let calls = 0;
    try {
      const promise = fetchMulti(
        `http://api.example.test:${origin.port}/v1/config`,
        {},
        {
          lookup: async () => [
            { address: "127.0.0.1", family: 4 },
            { address: "127.0.0.1", family: 4 },
            { address: "127.0.0.2", family: 4 },
          ],
          transport: (url, init) => {
            calls += 1;
            return fetch(url, init);
          },
        },
      );
      await expect(promise).rejects.toBeInstanceOf(RedirectRefusedError);
      expect(calls).toBe(1);
      expect(sink.seen).toEqual([]);
    } finally {
      origin.stop(true);
      sink.stop();
    }
  });

  test("the request asks the transport not to follow, through a proxy too", async () => {
    const inits: BunFetchRequestInit[] = [];
    const transport = async (_url: string, init: BunFetchRequestInit) => {
      inits.push(init);
      return new Response(null, { status: 308, headers: { location: "https://elsewhere.example:8443/x" } });
    };
    const direct = fetchMulti("http://127.0.0.1:9/v1/a", { method: "PUT", body: "x" }, { transport });
    await expect(direct).rejects.toThrow("to https://elsewhere.example:8443. The CLI does not follow redirects");
    const proxied = fetchMulti(
      "https://api.example.test/v1/a",
      { method: "PUT", body: "x" },
      { transport, env: { HTTPS_PROXY: "http://127.0.0.1:9" } },
    );
    await expect(proxied).rejects.toBeInstanceOf(RedirectRefusedError);
    expect(inits.map((init) => init.redirect)).toEqual(["manual", "manual"]);
  });

  test("a redirect with no location, or one that cannot be read, is refused too; 304 and 200 are answers", async () => {
    const answer = (status: number, location?: string) => async () =>
      new Response(null, { status, headers: location === undefined ? {} : { location } });
    const url = "http://127.0.0.1:9/v1/a";
    await expect(fetchMulti(url, {}, { transport: answer(302) })).rejects.toThrow("(HTTP 302) to no address.");
    await expect(fetchMulti(url, {}, { transport: answer(301, "http://[bad") })).rejects.toThrow(
      "to an unreadable address.",
    );
    await expect(fetchMulti(url, {}, { transport: answer(307, "mailto:a@example.com") })).rejects.toThrow(
      "to an address that is not a web address.",
    );
    await expect(fetchMulti(url, {}, { transport: answer(307, `http://${"a".repeat(300)}.test/`) })).rejects.toThrow(
      `to http://${"a".repeat(80)}....`,
    );
    expect((await fetchMulti(url, {}, { transport: answer(304) })).status).toBe(304);
    expect((await fetchMulti(url, {}, { transport: answer(200) })).status).toBe(200);
  });
});

describe("commands stop at a redirect from the endpoint", () => {
  function project(): string {
    const dir = scratch("sb-redirect-proj-");
    writeFileSync(
      join(dir, "sproutboat.jsonc"),
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-11-23" }`,
    );
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "index.js"), "export default { fetch() { return new Response('hi'); } };\n");
    return dir;
  }

  async function cli(dir: string, args: string[], env: Record<string, string>) {
    const home = scratch("sb-redirect-home-");
    const child = Bun.spawn([process.execPath, MAIN, ...args], {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        SPROUTBOAT_CONFIG_DIR: join(home, "config"),
        SPROUTBOAT_AUTH_USE_KEYRING: "false",
        SPROUTBOAT_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill(), 30_000);
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(timer);
    // Long failure lines are wrapped to the terminal width: compare with single spaces.
    return { code, out: (stdout + stderr).replace(/\s+/g, " "), killed: child.signalCode !== null };
  }

  /** A key in the environment, or a stored login for `url` (fake-login.ts) chosen with SPROUTBOAT_PROFILE. */
  function credentialsFor(url: string, stored: boolean) {
    if (!stored) return { SPROUTBOAT_API_URL: url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
    const login = fakeLogin(url);
    roots.push(login.dir);
    return { ...login.env, SPROUTBOAT_PROFILE: login.profile };
  }

  /** The (method, path) pairs a command sends when nothing redirects. */
  async function requestsOf(args: string[], stored: boolean): Promise<string[]> {
    const cloud = startFakeCloud({ appExists: true, teamKey: true, existingSecrets: { OLD: "x" } });
    const calls: string[] = [];
    const front = startRedirector(cloud.url, () => undefined, "", calls);
    try {
      const run = await cli(project(), args, credentialsFor(front.url, stored));
      expect(run.code).toBe(0);
      return [...new Set(calls)];
    } finally {
      front.stop();
      cloud.stop();
    }
  }

  // Each request the command sends, redirected in turn: every one stops it. Catches a caller that swallows the error.
  for (const [label, args, stored] of [
    ["deploy", ["deploy"], false],
    ["secrets put, waiting for the new version", ["secrets", "put", "API_KEY", "--value", SECRET_VALUE], false],
    ["whoami with a stored login", ["whoami"], true],
    ["logout", ["logout"], true],
    ["deploy with a stored login", ["deploy", "--no-wait"], true],
  ] as const)
    test(`${label}: a redirect on any of its requests stops it`, async () => {
      const pairs = await requestsOf([...args], stored);
      expect(pairs.length).toBeGreaterThan(0);
      for (const pair of pairs)
        await redirected(
          [...args],
          (method, path) => (`${method} ${path}` === pair ? 307 : undefined),
          undefined,
          {},
          stored,
        );
    }, 60_000);

  async function redirected(
    args: string[],
    redirect: (method: string, path: string) => number | undefined,
    setup?: (dir: string, apiUrl: string) => void,
    env: Record<string, string> = {},
    stored = false,
    options: Parameters<typeof startFakeCloud>[0] = {},
  ) {
    const cloud = startFakeCloud({ appExists: true, teamKey: true, existingSecrets: { OLD: "x" }, ...options });
    const sink = startSink();
    const front = startRedirector(cloud.url, redirect, `${sink.origin}/collect`);
    try {
      const dir = project();
      setup?.(dir, front.url);
      const run = await cli(dir, args, { ...credentialsFor(front.url, stored), ...env });
      expect(run.killed).toBe(false);
      expect(run.code).not.toBe(0);
      expect(run.out).toContain(`answered with a redirect`);
      expect(run.out).toContain(`to ${sink.origin}. The CLI does not follow redirects`);
      expect(run.out).not.toContain(FAKE_KEY);
      expect(run.out).not.toContain(SECRET_VALUE);
      expect(sink.seen).toEqual([]);
      return { run, cloud };
    } finally {
      front.stop();
      sink.stop();
      cloud.stop();
    }
  }

  for (const status of [301, 307])
    test(`secrets put: ${status} on the write`, async () => {
      const { run, cloud } = await redirected(
        ["secrets", "put", "API_KEY", "--value", SECRET_VALUE, "--no-deploy"],
        (method, path) => (method === "PUT" && path === "/v1/apps/hello/secrets/API_KEY" ? status : undefined),
      );
      expect(run.out).not.toContain("set API_KEY");
      expect(cloud.secrets).toEqual({ OLD: "x" });
    });

  for (const status of [302, 308])
    test(`secrets bulk: ${status} on the write`, async () => {
      const { run } = await redirected(
        ["secrets", "bulk", "values.json", "--no-deploy"],
        (method, path) => (method === "PATCH" && path === "/v1/apps/hello/secrets" ? status : undefined),
        (dir) => writeFileSync(join(dir, "values.json"), JSON.stringify({ API_KEY: SECRET_VALUE })),
      );
      expect(run.out).not.toMatch(/✓|\bset 1\b/);
    });

  test("deploy: 307 on the build", async () => {
    await redirected(["deploy", "--no-wait"], (method, path) =>
      method === "POST" && path === "/v1/apps/hello/builds" ? 307 : undefined,
    );
  });

  test("deploy: 302 on an upload", async () => {
    await redirected(["deploy", "--no-wait"], (method, path) =>
      method === "PUT" && path.startsWith("/v1/sources/") ? 302 : undefined,
    );
  });

  test("deploy --dry-run: a redirect on the endpoint check is an error, not skipped", async () => {
    await redirected(["deploy", "--dry-run"], (_method, path) => (path === "/v1/config" ? 301 : undefined));
  });

  test("deploy: 307 on the build progress stream ends the wait instead of reconnecting", async () => {
    await redirected(["deploy"], (method, path) =>
      method === "GET" && /^\/v1\/builds\/[^/]+\/events$/.test(path) ? 307 : undefined,
    );
  });

  test("revoking a key: a redirect is an error, not an unreachable server", async () => {
    const sink = startSink();
    const front = startRedirector("http://127.0.0.1:9", () => 307, `${sink.origin}/`);
    try {
      await expect(revokeKey(front.url, FAKE_KEY)).rejects.toBeInstanceOf(EndpointRedirectError);
      expect(sink.seen).toEqual([]);
    } finally {
      front.stop();
      sink.stop();
    }
  });

  test("login: a redirect while waiting for approval is an error, not a lost connection", async () => {
    const { run } = await redirected(
      ["login"],
      (method, path) => (method === "POST" && path === "/v1/device/token" ? 302 : undefined),
      undefined,
      { SPROUTBOAT_API_TOKEN: "" },
    );
    expect(run.out).not.toContain("lost contact");
  }, 20_000);

  test("whoami", async () => {
    await redirected(["whoami"], (method, path) => (method === "GET" && path === "/v1/whoami" ? 302 : undefined));
  });

  test("tail stops instead of reconnecting", async () => {
    await redirected(["tail", "hello"], (_method, path) => (path === "/v1/apps/hello/tail" ? 307 : undefined));
  });

  // The calls below swallow other failures, and most repeat a request an earlier caller makes first.

  test("deploy of a new app: a redirect on the app limit check is an error", async () => {
    const { run } = await redirected(
      ["deploy", "--no-wait"],
      (method, path) => (method === "GET" && path === "/v1/limits" ? 307 : undefined),
      undefined,
      {},
      false,
      { appExists: false, existingSecrets: {} },
    );
    expect(run.out).not.toContain("live");
  });

  test("deploy --dry-run: a redirect on the session lookup is an error, not a placeholder team", async () => {
    await redirected(["deploy", "--dry-run"], (_method, path) => (path === "/v1/whoami" ? 302 : undefined));
  });

  test("deploy: a redirect during the certificate wait is an error", async () => {
    const options = { certStates: ["pending", "ready"] } satisfies Parameters<typeof startFakeCloud>[0];
    const reads = (calls: string[]) => calls.filter((call) => call === "GET /v1/apps/hello").length;
    const cloud = startFakeCloud({ appExists: true, teamKey: true, ...options });
    const calls: string[] = [];
    const front = startRedirector(cloud.url, () => undefined, "", calls);
    try {
      expect((await cli(project(), ["deploy"], credentialsFor(front.url, false))).code).toBe(0);
    } finally {
      front.stop();
      cloud.stop();
    }
    let seen = 0;
    await redirected(
      ["deploy"],
      (method, path) => (method === "GET" && path === "/v1/apps/hello" && ++seen === reads(calls) ? 307 : undefined),
      undefined,
      {},
      false,
      options,
    );
  }, 60_000);

  test("login: a redirect on the check after approval says the new key was not saved", async () => {
    const { run } = await redirected(
      ["login"],
      (method, path) => (method === "GET" && path === "/v1/whoami" ? 302 : undefined),
      undefined,
      { SPROUTBOAT_API_TOKEN: "" },
    );
    expect(run.out).toContain("the key this approval created was not saved");
  }, 20_000);

  test("login: a redirect revoking the replaced key says the new login is saved", async () => {
    const cloud = startFakeCloud({ appExists: true, teamKey: true });
    const sink = startSink();
    const front = startRedirector(
      cloud.url,
      (method, path) => (method === "DELETE" && path === "/v1/keys/self" ? 307 : undefined),
      `${sink.origin}/`,
    );
    try {
      const login = fakeLogin(front.url);
      roots.push(login.dir);
      const store = join(login.dir, "sproutboat", "logins.json");
      writeFileSync(store, readFileSync(store, "utf8").replace(FAKE_KEY, "sbk_oldfakekey000000000"));
      const run = await cli(project(), ["login"], {
        ...login.env,
        SPROUTBOAT_PROFILE: login.profile,
        SPROUTBOAT_API_URL: front.url,
      });
      expect(run.code).not.toBe(0);
      expect(run.out).toContain("the new login is saved, but the key it replaces was not revoked");
      expect(run.out).not.toContain("the local login was kept");
      expect(readFileSync(store, "utf8")).toContain(FAKE_KEY);
      expect(sink.seen).toEqual([]);
    } finally {
      front.stop();
      sink.stop();
      cloud.stop();
    }
  }, 20_000);

  test("logout: a redirected revoke removes the local login, says the key is not revoked, and fails", async () => {
    const cloud = startFakeCloud({ appExists: true, teamKey: true });
    const sink = startSink();
    const front = startRedirector(
      cloud.url,
      (method, path) => (method === "DELETE" && path === "/v1/keys/self" ? 307 : undefined),
      `${sink.origin}/`,
    );
    try {
      const login = fakeLogin(front.url);
      roots.push(login.dir);
      const env = { ...login.env, SPROUTBOAT_PROFILE: login.profile, SPROUTBOAT_API_URL: front.url };
      const run = await cli(project(), ["logout"], env);
      expect(run.code).toBe(1);
      expect(run.out).toContain("the local login was removed, but the key was not revoked on the server");
      expect(readFileSync(join(login.dir, "sproutboat", "logins.json"), "utf8")).not.toContain(FAKE_KEY);
      expect(sink.seen).toEqual([]);
    } finally {
      front.stop();
      sink.stop();
      cloud.stop();
    }
  }, 20_000);

  test("moving an old store: a redirect stops the command, after the keys are moved", async () => {
    const config = scratch("sb-redirect-config-");
    mkdirSync(join(config, "sproutboat"));
    const { run } = await redirected(
      ["profile", "use", "default"],
      (_method, path) => (path === "/v1/whoami" ? 307 : undefined),
      (_dir, apiUrl) => {
        const entry = {
          token: FAKE_KEY,
          id: "org_acme",
          name: "acme",
          role: "developer",
          keyId: "key_7f2a",
          keyName: "CLI on testbox",
        };
        writeFileSync(
          join(config, "sproutboat", "credentials.json"),
          JSON.stringify({
            version: 1,
            activeApiUrl: apiUrl,
            profiles: { [apiUrl]: { token: FAKE_KEY, kind: "cloud", team: "acme", teams: { acme: entry } } },
          }),
        );
        writeFileSync(
          join(config, "sproutboat", "profiles.json"),
          JSON.stringify({ version: 1, activeProfile: "default", profiles: { default: { endpoint: apiUrl } } }),
        );
      },
      { SPROUTBOAT_CONFIG_DIR: config, SPROUTBOAT_API_TOKEN: "" },
    );
    expect(run.out).toContain("the saved keys were moved");
    expect(run.out).not.toContain("did not answer");
    expect(existsSync(join(config, "sproutboat", "logins.json"))).toBe(true);
  });

  test("Ctrl-C during a build: a redirected cancel says the build keeps running", async () => {
    const cloud = startFakeCloud({ appExists: true, teamKey: true, build: { mode: "hang" } });
    const sink = startSink();
    const calls: string[] = [];
    const front = startRedirector(
      cloud.url,
      (method) => (method === "DELETE" ? 307 : undefined),
      `${sink.origin}/`,
      calls,
    );
    try {
      const child = Bun.spawn([process.execPath, MAIN, "deploy"], {
        cwd: project(),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: scratch("sb-redirect-home-"),
          SPROUTBOAT_AUTH_USE_KEYRING: "false",
          SPROUTBOAT_NO_UPDATE_CHECK: "1",
          NO_COLOR: "1",
          SPROUTBOAT_API_URL: front.url,
          SPROUTBOAT_API_TOKEN: FAKE_KEY,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const deadline = Date.now() + 20_000;
      while (!calls.some((call) => call.endsWith("/events")) && Date.now() < deadline) await Bun.sleep(50);
      await Bun.sleep(200);
      child.kill("SIGINT");
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const out = (stdout + stderr).replace(/\s+/g, " ");
      expect(code).not.toBe(0);
      expect(out).toContain("the build was not canceled and keeps running");
      expect(sink.seen).toEqual([]);
    } finally {
      front.stop();
      sink.stop();
      cloud.stop();
    }
  }, 30_000);
});
