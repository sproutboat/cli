import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";

const MAIN = join(import.meta.dir, "main.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const FIXTURES = {
  garbage: "not json at all",
  truncated: '{"version":2,"profiles":{"default":{"apiUrl":"https://dash.sproutboat.com"',
  empty: "",
  "empty object": "{}",
  array: "[]",
  "other version": '{"version":1,"profiles":{}}',
  null: "null",
} satisfies Record<string, string>;

const COMMANDS = [["whoami"], ["profile", "list"], ["logout"], ["deploy", "--dry-run"], ["login"]];

async function cli(cwd: string, home: string, args: string[], env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd,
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
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out: (stdout + stderr).replace(/\s+/g, " ") };
}

test("an unreadable logins.json stops every command with its path and the way out, and is left as it was", async () => {
  const cloud = startFakeCloud({ appExists: true });
  try {
    const project = mkdtempSync(join(tmpdir(), "sb-store-proj-"));
    roots.push(project);
    writeFileSync(
      join(project, "sproutboat.jsonc"),
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-11-23" }`,
    );
    mkdirSync(join(project, "src"));
    writeFileSync(join(project, "src", "index.js"), "export default { fetch() { return new Response('hi'); } };\n");
    for (const [name, text] of Object.entries(FIXTURES)) {
      const home = mkdtempSync(join(tmpdir(), "sb-store-home-"));
      roots.push(home);
      const file = join(home, "config", "sproutboat", "logins.json");
      mkdirSync(join(home, "config", "sproutboat"), { recursive: true });
      writeFileSync(file, text);
      for (const args of COMMANDS)
        for (const token of ["", FAKE_KEY]) {
          const run = await cli(project, home, args, { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: token });
          const label = `${name}: ${args.join(" ")}${token ? " with a token" : ""}`;
          expect({ label, code: run.code }).toEqual({ label, code: 1 });
          expect(run.out).toContain(`✗ ${file} is not a login file this CLI can read`);
          expect(run.out).toContain(`mv "${file}" "${file}.bad" && sproutboat login`);
          expect(run.out).not.toContain("Bun v");
          expect(run.out).not.toMatch(/\bat \S+ \(|credentials\.ts/);
          expect(run.out).not.toContain(FAKE_KEY);
          expect(readFileSync(file, "utf8")).toBe(text);
        }
    }
  } finally {
    cloud.stop();
  }
}, 120_000);

test("a logins.json the system will not open stops the same way", async () => {
  const project = mkdtempSync(join(tmpdir(), "sb-store-proj-"));
  roots.push(project);
  const fixtures: [string, (file: string) => void][] = [["a directory", (file) => mkdirSync(file)]];
  // Root reads a file whatever its mode says.
  if (process.getuid?.() !== 0) fixtures.push(["no permission", (file) => writeFileSync(file, "{}", { mode: 0 })]);
  for (const [name, make] of fixtures) {
    const home = mkdtempSync(join(tmpdir(), "sb-store-home-"));
    roots.push(home);
    const file = join(home, "config", "sproutboat", "logins.json");
    mkdirSync(join(home, "config", "sproutboat"), { recursive: true });
    make(file);
    const run = await cli(project, home, ["whoami"], {});
    expect({ name, code: run.code }).toEqual({ name, code: 1 });
    expect(run.out).toContain(`✗ ${file} is not a login file this CLI can read`);
    expect(run.out).not.toContain("Bun v");
  }
});
