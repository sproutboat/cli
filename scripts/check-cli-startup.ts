// Exercise the executable itself. Running main.ts under Bun does not test the compile flags.
import { mkdtemp, mkdir, rename, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = resolve(process.argv[2]!);
const root = await mkdtemp(join(tmpdir(), "sb-startup-"));
const project = join(root, "project");
const expected = crypto.randomUUID();
const stored = crypto.randomUUID();
const calls: string[] = [];
function endpoint(name: string) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/v1/config") return Response.json({ ingress: { domain: "example.test" } });
      const app = /^\/v1\/apps\/([^/]+)\/secrets$/.exec(new URL(req.url).pathname)?.[1];
      if (app === undefined && new URL(req.url).pathname !== "/v1/whoami") return new Response(null, { status: 404 });
      const header = req.headers.get("authorization");
      const source = header === "Bearer " + expected ? "shell" : header === "Bearer " + stored ? "stored" : "other";
      calls.push([name, source, ...(app === undefined ? [] : [app])].join("/"));
      if (app !== undefined) return Response.json({ secrets: [] });
      return Response.json({
        organization: "org_1",
        organization_slug: "test",
        organization_name: "test",
        key: { id: "k1", name: "test" },
      });
    },
  });
  return { server, url: "http://127.0.0.1:" + server.port };
}
const home = endpoint("home");
const alternate = endpoint("alternate");
const errors: string[] = [];
async function check(label: string, command: string, env: Record<string, string>, want: string, says = "") {
  calls.length = 0;
  const child = Bun.spawn([binary, ...command.split(" ")], {
    cwd: project,
    env: {
      HOME: root,
      PATH: process.env.PATH ?? "",
      SPROUTBOAT_CONFIG_DIR: root,
      SPROUTBOAT_INSECURE_STORAGE: "1",
      SPROUTBOAT_NO_UPDATE_CHECK: "1",
      ...env,
    },
    stdout: "ignore",
    stderr: "pipe",
    timeout: 10000,
  });
  const stderr = await new Response(child.stderr).text();
  const exit = await child.exited;
  console.log(label, "exit", exit, "loopback", calls.join(",") || "none");
  if (exit !== 0 || calls.join(",") !== want || !stderr.includes(says)) errors.push(label);
}
try {
  await mkdir(project);
  await mkdir(join(root, "sproutboat"));
  await writeFile(
    join(root, "sproutboat", "logins.json"),
    JSON.stringify({
      version: 2,
      activeProfile: "default",
      profiles: {
        default: {
          endpoint: home.url,
          kind: "cloud",
          team: "test",
          store: "file",
          teams: {
            test: { id: "org_1", name: "test", role: "", keyId: "k1", keyName: "test", store: "file", token: stored },
          },
        },
      },
    }),
    { mode: 0o600 },
  );
  await check("saved profile control", "whoami", {}, "home/stored");
  const config = join(project, "bunfig.toml");
  await writeFile(config, 'preload = ["./absent-preload.ts"]\n');
  await check("ignore preload", "--version", {}, "");
  await check("ignore preload with a profile", "whoami", {}, "home/stored");
  await rm(config);
  const dotenv = join(project, ".env");
  await writeFile(dotenv, "SPROUTBOAT_API_URL=" + alternate.url + "\n");
  await check("ignore file URL", "whoami", { SPROUTBOAT_API_TOKEN: expected }, "home/shell");
  await check("saved login stays scoped", "whoami", {}, "home/stored");
  await check("legacy shell key", "whoami", { SPROUTBOAT_TOKEN: expected }, "home/shell");
  for (const name of ["SPROUTBOAT_API_TOKEN", "SPROUTBOAT_TOKEN"]) {
    await writeFile(dotenv, name + "=" + crypto.randomUUID() + "\n");
    await check("ignore file " + name, "whoami", {}, "home/stored");
  }
  await writeFile(dotenv, "SPROUTBOAT_PROFILE=absent\n");
  await check("ignore file profile", "whoami", {}, "home/stored", "ignored in .env: SPROUTBOAT_PROFILE;");
  // The one name still read from .env: without it a command would act on the top-level app.
  await writeFile(
    join(project, "wrangler.jsonc"),
    '{"name":"shop","main":"index.js","compatibility_date":"2026-11-22","env":{"staging":{}}}\n',
  );
  await writeFile(dotenv, "CLOUDFLARE_ENV=staging\nSPROUTBOAT_API_URL=" + alternate.url + "\n");
  await check("environment from .env", "secrets list", {}, "home/stored/shop-staging");
  await check("shell environment wins", "secrets list", { CLOUDFLARE_ENV: "" }, "home/stored/shop");
  const app = join(project, "app");
  await mkdir(app);
  await rename(join(project, "wrangler.jsonc"), join(app, "wrangler.jsonc"));
  await check("environment with --cwd", "--cwd app secrets list", {}, "home/stored/shop-staging");
  await rename(dotenv, join(project, ".env.development.local"));
  await check("environment from .env.development.local", "secrets list app", {}, "home/stored/shop-staging");
  await rm(join(project, ".env.development.local"));
  await rm(app, { recursive: true });
  await writeFile(dotenv, "SPROUTBOAT_API_URL=" + home.url + "\n");
  await check(
    "explicit shell URL",
    "whoami",
    { SPROUTBOAT_API_URL: alternate.url, SPROUTBOAT_API_TOKEN: expected },
    "alternate/shell",
  );
} finally {
  home.server.stop(true);
  alternate.server.stop(true);
  await rm(root, { recursive: true, force: true });
}
if (errors.length) throw new Error("CLI startup checks failed: " + errors.join(", "));
