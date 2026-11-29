import { withoutNotice } from "./test-notice";
import { CURRENT_COMPAT_DATE } from "./wrangler-config";
import { PROCESS_GLOBAL_DATE } from "./bundle";
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("management commands work without application source or build artifacts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sb-management-"));
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      if (request.headers.get("x-api-key") !== "test-token") return new Response("unauthorized", { status: 401 });
      if (path.endsWith("/activate")) return Response.json({ url: "https://example.test" });
      if (path.includes("/logs/")) return new Response("example log\n");
      if (path.endsWith("/v1")) return Response.json({ id: "v1", active: true });
      return Response.json([{ id: "v1", artifact: "artifact", deployedAt: "2026-09-09", active: true }]);
    },
  });
  try {
    await writeFile(
      join(directory, "sproutboat.jsonc"),
      JSON.stringify({
        name: "management-test",
        main: "src/missing-entry.js",
        compatibility_date: "2026-09-07",
      }),
    );
    for (const args of [
      ["versions", "list"],
      ["versions", "view", "v1"],
      ["rollback", "v1"],
      ["tail", "--recent"],
      ["tail", "--sprout"],
    ]) {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args, directory], {
        env: {
          ...process.env,
          SPROUTBOAT_API_URL: `http://127.0.0.1:${server.port}`,
          SPROUTBOAT_TOKEN: "test-token",
          SPROUTBOAT_NO_UPDATE_CHECK: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timeout = setTimeout(() => child.kill(), 5000);
      try {
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect({ command: args.join(" "), code, stderr: withoutNotice(stderr) }).toEqual({
          command: args.join(" "),
          code: 0,
          stderr: "",
        });
        expect(stdout.length).toBeGreaterThan(0);
      } finally {
        clearTimeout(timeout);
        child.kill();
      }
    }
    expect(requests).toEqual([
      "GET /v1/config", // `versions` and `rollback` ask which kind of control plane this is: a Cloud has no version history, so it answers without a request
      "GET /api/projects/management-test/deployments",
      "GET /v1/config",
      "GET /api/projects/management-test/deployments/v1",
      "GET /v1/config",
      "POST /api/projects/management-test/deployments/v1/activate",
      "GET /v1/config", // `tail` asks which kind of control plane this is (a Cloud has its own routes), then takes the Community ones
      "GET /api/projects/management-test/logs/recent",
      "GET /v1/config",
      "GET /api/projects/management-test/logs/sprout",
    ]);
  } finally {
    server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);

test("init scaffolds a wrangler.jsonc with the current compatibility date, and the next check is clean", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sb-init-"));
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "init", "hello"], {
      cwd: directory,
      env: { ...process.env, SPROUTBOAT_NO_UPDATE_CHECK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).toBe(0);
    // The deprecated sproutboat.jsonc is not written: `check` used to warn about the file `init` had just made.
    expect(await Bun.file(join(directory, "hello", "sproutboat.jsonc")).exists()).toBe(false);
    const config = JSON.parse(await Bun.file(join(directory, "hello", "wrangler.jsonc")).text());
    // The starter uses the newest date the CLI knows, from which handlers get (request, env, ctx) and bindings behave like Workers, so `check` has nothing to say about it.
    expect(config.compatibility_date).toBe(CURRENT_COMPAT_DATE);
    expect(CURRENT_COMPAT_DATE >= PROCESS_GLOBAL_DATE).toBe(true); // the newest gate the CLI knows
    const handler = await Bun.file(join(directory, "hello", "src", "index.js")).text();
    expect(handler).toContain("fetch(request, env, ctx)");
    const check = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "check", join(directory, "hello")], {
      env: { ...process.env, SPROUTBOAT_NO_UPDATE_CHECK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      check.exited,
      new Response(check.stdout).text(),
      new Response(check.stderr).text(),
    ]);
    expect({ code, stderr: withoutNotice(stderr) }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toContain("check passed");
    expect(stdout).not.toContain("deprecated");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// baronunread/sproutboat#204 — logging into a second endpoint used to
// silently repoint the machine-wide active endpoint, so `whoami` and `deploy`
// could disagree about which endpoint an unrelated project would target.
test("login to a second endpoint keeps whoami reporting the first, with the source", async () => {
  const configDirectory = await mkdtemp(join(tmpdir(), "sb-login-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ profile: { username: "prod-account" }, user: { email: "prod@example.test" } }),
  });
  const env = (extra: Record<string, string> = {}) => ({
    ...process.env,
    SPROUTBOAT_CONFIG_DIR: configDirectory,
    SPROUTBOAT_NO_UPDATE_CHECK: "1",
    ...extra,
  });
  const run = async (args: string[], extra: Record<string, string> = {}) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
      env: env(extra),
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
  try {
    const prodUrl = `http://127.0.0.1:${server.port}`;
    const first = await run(["login", "--api-url", prodUrl, "--token", "prod-token"]);
    expect(first).toEqual({
      code: 0,
      stdout: expect.stringContaining(`endpoint  ${prodUrl}  (--api-url)`),
      stderr: "",
    });
    expect(first.stdout).toContain('stored as the profile "default"');
    expect(first.stdout).not.toContain("the default profile stays");

    const second = await run(["login", "--api-url", "http://127.0.0.1:1", "--token", "dev-token"]);
    expect(second.stdout).toContain(`the default profile stays "default" (${prodUrl})`);

    const who = await run(["whoami"]);
    expect(who).toEqual({
      code: 0,
      stdout: expect.stringContaining(`endpoint  ${prodUrl}  (profile default)`),
      stderr: "",
    });
    expect(who.stdout).toContain("prod-account");
  } finally {
    server.stop(true);
    await rm(configDirectory, { recursive: true, force: true });
  }
}, 30000);
