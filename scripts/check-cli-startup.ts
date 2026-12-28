// Exercise the executable itself. Running main.ts under Bun does not test the compile flags.
import { mkdtemp, mkdir, rename, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = resolve(process.argv[2]!);
const root = await mkdtemp(join(tmpdir(), "sb-startup-"));
const project = join(root, "project");
const expected = crypto.randomUUID();
const stored = crypto.randomUUID();
const fromFile = crypto.randomUUID();
const calls: string[] = [];
let askedForKind = 0; // GET /v1/config: is this address a Cloud?
function endpoint(name: string) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/v1/config") {
        askedForKind += 1;
        return Response.json({ ingress: { domain: "example.test" } });
      }
      const app = /^\/v1\/apps\/([^/]+)\/secrets$/.exec(new URL(req.url).pathname)?.[1];
      if (app === undefined && new URL(req.url).pathname !== "/v1/whoami") return new Response(null, { status: 404 });
      const header = req.headers.get("authorization");
      const source =
        header === "Bearer " + expected
          ? "shell"
          : header === "Bearer " + stored
            ? "stored"
            : header === "Bearer " + fromFile
              ? "file"
              : "other";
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
async function check(label: string, command: string, env: Record<string, string>, want: string, says = "", code = 0) {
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
  if (exit !== code || calls.join(",") !== want || !stderr.includes(says)) errors.push(label);
}
try {
  await mkdir(project);
  await mkdir(join(root, "sproutboat"));
  const login = (endpoint: string) => ({
    endpoint,
    kind: "cloud",
    team: "test",
    store: "file",
    teams: {
      test: { id: "org_1", name: "test", role: "", keyId: "k1", keyName: "test", store: "file", token: stored },
    },
  });
  await writeFile(
    join(root, "sproutboat", "logins.json"),
    JSON.stringify({
      version: 2,
      activeProfile: "default",
      profiles: { default: login(home.url), other: login(alternate.url) },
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
  // An address in a file stops a command before it asks any Cloud, whatever token or login is there.
  for (const name of ["SPROUTBOAT_API_URL", "SPROUTBOAT_CONFIG_DIR"]) {
    await writeFile(dotenv, name + "=" + alternate.url + "\nSPROUTBOAT_API_TOKEN=" + fromFile + "\n");
    const says = name + " is set in .env";
    const unset = { [name]: "" };
    await check("stop on file " + name, "whoami", unset, "", says, 1);
    await check("stop with a shell key", "whoami", { ...unset, SPROUTBOAT_API_TOKEN: expected }, "", says, 1);
    await check("stop with a profile", "--profile other whoami", unset, "", says, 1);
    await check("local commands go on", "profile list", unset, "");
  }
  await check("a shell folder wins", "whoami", {}, "home/file");
  const noFolder = { SPROUTBOAT_CONFIG_DIR: "" };
  for (const command of ["profile use other", "profile team test"])
    await check("stop before " + command, command, noFolder, "", "SPROUTBOAT_CONFIG_DIR is set", 1);
  await writeFile(dotenv, "SPROUTBOAT_API_URL=" + home.url + "\nSPROUTBOAT_API_TOKEN=" + fromFile + "\n");
  await check("shell address, file key", "whoami", { SPROUTBOAT_API_URL: alternate.url }, "alternate/file");
  await check("flag address, file key", "--api-url " + alternate.url + " whoami", {}, "alternate/file");
  const shellKey = { SPROUTBOAT_API_TOKEN: expected };
  await check("shell address and key", "whoami", { ...shellKey, SPROUTBOAT_API_URL: alternate.url }, "alternate/shell");
  // The settings a project may carry.
  for (const name of ["SPROUTBOAT_API_TOKEN", "SPROUTBOAT_TOKEN"]) {
    await writeFile(dotenv, name + "=" + fromFile + "\n");
    await check("file " + name, "whoami", {}, "home/file");
    await check("the shell wins over file " + name, "whoami", { [name]: expected }, "home/shell");
    await check("an empty shell value wins", "whoami", { [name]: "" }, "home/stored");
  }
  await writeFile(dotenv, "SPROUTBOAT_PROFILE=other\nSPROUTBOAT_ZIG=/absent\n");
  await check("file profile", "whoami", {}, "alternate/stored", "ignored in .env: SPROUTBOAT_ZIG;");
  await check("a shell profile wins", "whoami", { SPROUTBOAT_PROFILE: "default" }, "home/stored");
  // A key from the shell does not follow a profile that a file chose, also when a file only names the key.
  const refused = "a token you give yourself is not sent to an address a file chose";
  await check("file profile, shell key", "whoami", shellKey, "", refused, 1);
  await check("file profile, older shell key", "whoami", { SPROUTBOAT_TOKEN: expected }, "", refused, 1);
  await check("file profile, key flag", "login --token " + expected, {}, "", refused, 1);
  await check("profile flag, shell key", "--profile other whoami", shellKey, "alternate/shell");
  await writeFile(dotenv, "SPROUTBOAT_PROFILE=other\nA=$MY_KEY\nSPROUTBOAT_API_TOKEN=${A}\n");
  await check("file profile, named shell key", "whoami", { MY_KEY: expected }, "", refused, 1);
  await writeFile(dotenv, "SPROUTBOAT_PROFILE=other\nSPROUTBOAT_API_TOKEN=" + fromFile + "\n");
  await check("file profile and file key", "whoami", {}, "alternate/file");
  await writeFile(dotenv, "SPROUTBOAT_ACCOUNT=elsewhere\n");
  const mismatch = 'belongs to the team "test", but the account is "elsewhere"';
  await writeFile(
    join(project, "wrangler.jsonc"),
    '{"name":"shop","main":"index.js","compatibility_date":"2026-11-22","env":{"staging":{}}}\n',
  );
  await check("shell key, file team", "secrets list", shellKey, "home/shell", mismatch, 1);
  // A deploy goes to the team of the token in .env, not to the stored login's. A dry run resolves it the same way.
  await writeFile(join(project, "index.js"), 'export default { fetch() { return new Response("x"); } };\n');
  await writeFile(dotenv, "SPROUTBOAT_API_TOKEN=" + fromFile + "\n");
  askedForKind = 0;
  await check("deploy with a file key", "deploy --dry-run", {}, "home/file,home/file/shop");
  if (askedForKind !== 1) errors.push("a file key does not rely on the stored login's Cloud");
  await check("deploy with a shell key", "deploy --dry-run", shellKey, "home/shell,home/shell/shop");
  await writeFile(dotenv, "SPROUTBOAT_ACCOUNT=elsewhere\n");
  await check("deploy with a file team", "deploy --dry-run", shellKey, "home/shell", mismatch);
  await writeFile(dotenv, "SPROUTBOAT_LIMITS_MEMORY_MB=none\n");
  await check("file limits", "deploy --dry-run", {}, "", "SPROUTBOAT_LIMITS_MEMORY_MB must be an integer", 1);
  // Without CLOUDFLARE_ENV a command would act on the top-level app. A quote that is never closed does not hide it.
  await writeFile(dotenv, 'NAME="open\nDIR="C:\\\\dir\\\\"\nCLOUDFLARE_ENV="staging"\n');
  await check("environment from .env", "secrets list", {}, "home/stored/shop-staging");
  await check("shell environment wins", "secrets list", { CLOUDFLARE_ENV: "" }, "home/stored/shop");
  const app = join(project, "app");
  await mkdir(app);
  await rename(join(project, "wrangler.jsonc"), join(app, "wrangler.jsonc"));
  await check("environment with --cwd", "--cwd app secrets list", {}, "home/stored/shop-staging");
  await rename(dotenv, join(project, ".env.development.local"));
  await check("environment from .env.development.local", "secrets list app", {}, "home/stored/shop-staging");
} finally {
  home.server.stop(true);
  alternate.server.stop(true);
  await rm(root, { recursive: true, force: true });
}
if (errors.length) throw new Error("CLI startup checks failed: " + errors.join(", "));
