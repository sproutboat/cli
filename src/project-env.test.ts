import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflareEnv, ignoredSettings, ProjectEnvError } from "./project-env";

const root = mkdtempSync(join(tmpdir(), "sb-project-env-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function folder(files: Record<string, string>): string {
  const dir = join(root, String(n++));
  mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test("CLOUDFLARE_ENV comes from the shell, else from the .env files, the most specific first", () => {
  const files = {
    ".env": 'API_KEY=x\nexport CLOUDFLARE_ENV="base" # note\n',
    ".env.development": "CLOUDFLARE_ENV=dev\n",
    ".env.production": "CLOUDFLARE_ENV=prod\n",
    ".env.local": "CLOUDFLARE_ENV=local\n",
  };
  const dir = folder(files);
  expect(cloudflareEnv(dir, { CLOUDFLARE_ENV: "shell" })).toBe("shell");
  expect(cloudflareEnv(dir, { CLOUDFLARE_ENV: "" })).toBeUndefined();
  expect(cloudflareEnv(dir, {})).toBe("local");
  expect(cloudflareEnv(dir, { NODE_ENV: "test" })).toBe("base");
  const { ".env.local": _, ...rest } = files;
  expect(cloudflareEnv(folder(rest), {})).toBe("dev");
  expect(cloudflareEnv(folder(rest), { NODE_ENV: "production" })).toBe("prod");
  expect(cloudflareEnv(folder({ ".env": files[".env"], ".env.local": "OTHER=1\n" }), {})).toBe("base");
});

test("the .local file of the mode comes first, and BUN_ENV chooses the mode before NODE_ENV", () => {
  const dir = folder({
    ".env.development.local": "CLOUDFLARE_ENV=dev-local\n",
    ".env.production.local": "CLOUDFLARE_ENV=\n",
    ".env.test.local": "CLOUDFLARE_ENV=test-local\n",
    ".env.local": "CLOUDFLARE_ENV=local\n",
  });
  expect(cloudflareEnv(dir, {})).toBe("dev-local");
  expect(cloudflareEnv(dir, { NODE_ENV: "production" })).toBeUndefined();
  expect(cloudflareEnv(dir, { NODE_ENV: "test" })).toBe("test-local");
  expect(cloudflareEnv(dir, { BUN_ENV: "test", NODE_ENV: "production" })).toBe("test-local");
  expect(cloudflareEnv(dir, { BUN_ENV: "", NODE_ENV: "production" })).toBe("dev-local");
});

test("a quote that never closes stops the command only when it hides CLOUDFLARE_ENV, and shows no value", () => {
  for (const text of [
    'NAME="s3cret\nCLOUDFLARE_ENV=staging\n',
    'DIR="C:\\s3cret\\"\r\nexport CLOUDFLARE_ENV=staging\r\n',
  ]) {
    const dir = folder({ ".env": text });
    expect(() => cloudflareEnv(dir, {})).toThrow(ProjectEnvError);
    expect(() => cloudflareEnv(dir, {})).toThrow(/^\.env:1: a quote is not closed/);
    expect(() => cloudflareEnv(dir, {})).not.toThrow(/s3cret/);
    expect(cloudflareEnv(dir, { CLOUDFLARE_ENV: "shell" })).toBe("shell");
  }
  expect(() => cloudflareEnv(folder({ ".env": 'A=1\nCLOUDFLARE_ENV="staging\n' }), {})).toThrow(/^\.env:2: /);
  expect(cloudflareEnv(folder({ ".env": 'CLOUDFLARE_ENV=staging\nNAME="abc\n' }), {})).toBe("staging");
  expect(cloudflareEnv(folder({ ".env": 'NAME="abc\n' }), {})).toBeUndefined();
});

test("ignoredSettings names what a .env file sets and the shell does not", () => {
  const names = ["SPROUTBOAT_PROFILE", "SPROUTBOAT_API_TOKEN", "SPROUTBOAT_API_URL"];
  const dir = folder({ ".env": "SPROUTBOAT_API_TOKEN=x\nOTHER=1\n", ".env.local": "SPROUTBOAT_PROFILE=y\n" });
  expect(ignoredSettings(names, dir, {})).toEqual(["SPROUTBOAT_PROFILE", "SPROUTBOAT_API_TOKEN"]);
  expect(ignoredSettings(names, dir, { SPROUTBOAT_API_TOKEN: "" })).toEqual(["SPROUTBOAT_PROFILE"]);
  expect(ignoredSettings(names, folder({}), {})).toEqual([]);
});

// The commands, not the function: --no-env-file keeps Bun from loading the files itself, as in the released program.
test("commands use the .env of the folder they were started in, also with --cwd", async () => {
  const dir = folder({ ".env": "CLOUDFLARE_ENV=staging\nSPROUTBOAT_PROFILE=absent\n" });
  const app = join(dir, "app");
  mkdirSync(join(app, "dist"), { recursive: true });
  writeFileSync(join(app, ".env"), "CLOUDFLARE_ENV=other\n");
  writeFileSync(join(app, "index.js"), 'export default { fetch() { return new Response("x"); } };\n');
  writeFileSync(
    join(app, "wrangler.jsonc"),
    '{"name":"shop","main":"index.js","compatibility_date":"2026-11-22","env":{"staging":{},"other":{}}}',
  );
  for (const name of ["shop", "shop-staging", "shop-other"]) {
    writeFileSync(join(app, "dist", name), "#!/bin/sh\n");
    chmodSync(join(app, "dist", name), 0o755);
  }
  const { CLOUDFLARE_ENV: _a, BUN_ENV: _b, NODE_ENV: _c, ...inherited } = process.env;
  const run = async (args: string[], cwd: string) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "main.ts"), ...args], {
      cwd,
      env: { ...inherited, SPROUTBOAT_NO_UPDATE_CHECK: "1", SPROUTBOAT_CONFIG_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, out + err).toBe(0);
    return out + err;
  };
  expect(await run(["--cwd", "app", "run", "--check"], dir)).toContain("ready to launch shop-staging ");
  expect(await run(["run", "app", "--check"], dir)).toContain("ready to launch shop-staging ");
  expect(await run(["run", "--check"], app)).toContain("ready to launch shop-other ");
  expect(await run(["--cwd", "app", "check"], dir)).toContain("shop-staging");
}, 30000);

test("no file, an empty value and a folder named .env select no environment", () => {
  expect(cloudflareEnv(folder({}), {})).toBeUndefined();
  expect(cloudflareEnv(folder({ ".env": "CLOUDFLARE_ENV=\n" }), {})).toBeUndefined();
  const dir = folder({});
  mkdirSync(join(dir, ".env"));
  expect(cloudflareEnv(dir, {})).toBeUndefined();
});
