import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "main.ts");
const home = mkdtempSync(join(tmpdir(), "sb-flag-usage-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function cli(args: string[]) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: home,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      SPROUTBOAT_CONFIG_DIR: join(home, "config"),
      SPROUTBOAT_AUTH_USE_KEYRING: "false",
      SPROUTBOAT_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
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

const CASES: [string[], string, string][] = [
  [["deploy", "--secrets-file"], "--secrets-file", "usage: sproutboat deploy [project-dir] [--dry-run]"],
  [["deploy", "--account"], "--account", "usage: sproutboat deploy [project-dir]"],
  [["deploy", "--module"], "--module", "usage: sproutboat deploy [project-dir]"],
  [["domains", "add", "--account"], "--account", "usage: sproutboat domains <list | add <host>"],
  [["secrets", "list", "--account"], "--account", "usage: sproutboat secrets list [project-dir]"],
  [["secrets", "put", "--account"], "--account", "usage: sproutboat secrets put <NAME> [project-dir]"],
  [["secrets", "bulk", "--account"], "--account", "usage: sproutboat secrets bulk [file.json | file.env]"],
  [["login", "--account"], "--account", "usage: sproutboat login [--api-url <url>] [--token <token>]"],
  [["login", "--token"], "--token", "usage: sproutboat login [--api-url <url>] [--token <token>]"],
  [["login", "--account", "--insecure-storage"], "--account", "usage: sproutboat login [--api-url <url>]"],
  // a global flag: the usage of the command it came with, which lists it
  [["deploy", "--api-url"], "--api-url", "usage: sproutboat deploy [project-dir]"],
  [["whoami", "--api-url"], "--api-url", "usage: sproutboat whoami"],
  // a global flag the command's usage does not list: the global usage
  [["deploy", "--profile"], "--profile", "usage: sproutboat <command> [-c, --config <file>]"],
];

test("a flag with no value prints the command's own usage, with no unfilled placeholder", async () => {
  for (const [args, flag, usage] of CASES) {
    const run = await cli(args);
    expect({ args, code: run.code }).toEqual({ args, code: 2 });
    expect(run.out).toContain(`✗ ${flag} needs a value`);
    expect(run.out).toContain(usage);
    expect(run.out).not.toContain("${");
  }
}, 30_000);
