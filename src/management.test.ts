import { withoutNotice } from "./test-notice";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import { CURRENT_COMPAT_DATE } from "./wrangler-config";
import { PROCESS_GLOBAL_DATE } from "./bundle";
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("management commands work without application source or build artifacts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sb-management-"));
  const cloud = startFakeCloud({ appExists: true });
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
      ["deployments", "list"],
      ["deployments", "status"],
      ["secrets", "list"],
      ["versions", "list"],
      ["rollback", "v1"],
    ]) {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
        cwd: directory,
        env: {
          ...process.env,
          SPROUTBOAT_API_URL: cloud.url,
          SPROUTBOAT_TOKEN: FAKE_KEY,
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
        // versions and rollback answer that a Cloud has none (exit 1); the others read what the Cloud holds.
        const refused = args[0] === "versions" || args[0] === "rollback";
        expect({ command: args.join(" "), code, stderr: refused ? "" : withoutNotice(stderr) }).toEqual({
          command: args.join(" "),
          code: refused ? 1 : 0,
          stderr: "",
        });
        expect(refused ? stderr : stdout).not.toBe("");
      } finally {
        clearTimeout(timeout);
        child.kill();
      }
    }
  } finally {
    cloud.stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);

test("init scaffolds a wrangler.jsonc with the current compatibility date, and the next check is clean", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sb-init-"));
  try {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "main.ts"), "init", "hello", "--template", "hello"],
      {
        cwd: directory,
        env: { ...process.env, SPROUTBOAT_NO_UPDATE_CHECK: "1" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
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
    expect(stdout).toContain("✓ checked          hello");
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
  const cloudOf = (slug: string) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/v1/config") return Response.json({ ingress: { domain: "example.test" } });
        if (path === "/v1/whoami")
          return Response.json({
            organization: "org_1",
            organization_slug: slug,
            organization_name: slug,
            key: { id: "k", name: "CLI" },
          });
        return new Response("not found", { status: 404 });
      },
    });
  const server = cloudOf("prod-account");
  const second = cloudOf("dev-account");
  const env = (extra: Record<string, string> = {}) => ({
    ...process.env,
    SPROUTBOAT_CONFIG_DIR: configDirectory,
    SPROUTBOAT_NO_UPDATE_CHECK: "1",
    SPROUTBOAT_INSECURE_STORAGE: "1",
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
    expect(first.stdout).toContain("saved the key for prod-account");

    const other = await run(["login", "--api-url", `http://127.0.0.1:${second.port}`, "--token", "dev-token"]);
    expect(other.code).toBe(0);
    expect(other.stdout).toContain("saved the key for dev-account");

    const who = await run(["whoami"]);
    expect(who).toEqual({
      code: 0,
      stdout: expect.stringContaining(`endpoint  ${prodUrl}  (profile default)`),
      stderr: "",
    });
    expect(who.stdout).toContain("prod-account");
  } finally {
    server.stop(true);
    second.stop(true);
    await rm(configDirectory, { recursive: true, force: true });
  }
}, 30000);
