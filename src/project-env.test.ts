import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflareEnv } from "./project-env";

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

test("no file, an empty value and a folder named .env select no environment", () => {
  expect(cloudflareEnv(folder({}), {})).toBeUndefined();
  expect(cloudflareEnv(folder({ ".env": "CLOUDFLARE_ENV=\n" }), {})).toBeUndefined();
  const dir = folder({});
  mkdirSync(join(dir, ".env"));
  expect(cloudflareEnv(dir, {})).toBeUndefined();
});
