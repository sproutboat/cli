import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutCredentials } from "./child-env";
import { terminalInitIo } from "./init";
import { openInBrowser } from "./open-url";

const FAKE_TOKEN = "fake-token-NOT-REAL";
const dir = mkdtempSync(join(tmpdir(), "sb-child-env-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A program that writes the names of its environment variables to `<name>.env` and exits 0. */
function stub(name: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nenv | cut -d= -f1 > "${dir}/${name}.env"\n`);
  chmodSync(path, 0o755);
  return path;
}

function seen(name: string): string[] {
  return readFileSync(join(dir, `${name}.env`), "utf8")
    .trim()
    .split("\n");
}

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const name of ["SPROUTBOAT_API_TOKEN", "SPROUTBOAT_TOKEN", "SPROUTBOAT_ACCOUNT"])
    saved[name] = process.env[name];
  process.env.SPROUTBOAT_API_TOKEN = FAKE_TOKEN;
  process.env.SPROUTBOAT_TOKEN = FAKE_TOKEN;
  process.env.SPROUTBOAT_ACCOUNT = "acme";
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

test("withoutCredentials drops only the key variables, and leaves the environment it copies alone", () => {
  const env = { PATH: "/bin", SPROUTBOAT_API_TOKEN: FAKE_TOKEN, SPROUTBOAT_TOKEN: FAKE_TOKEN, SPROUTBOAT_ACCOUNT: "a" };
  expect(withoutCredentials(env)).toEqual({ PATH: "/bin", SPROUTBOAT_ACCOUNT: "a" });
  expect(withoutCredentials({ sproutboat_api_token: FAKE_TOKEN, Sproutboat_Token: FAKE_TOKEN, A: "1" })).toEqual({
    A: "1",
  });
  expect(env.SPROUTBOAT_API_TOKEN).toBe(FAKE_TOKEN);
  expect(process.env.SPROUTBOAT_API_TOKEN).toBe(FAKE_TOKEN);
});

test("the browser opener does not get the Sproutboat key, and keeps what it needs to find the display", async () => {
  stub("xdg-open");
  const opened = openInBrowser("https://example.invalid/device", {
    platform: "linux",
    env: { ...process.env, PATH: `${dir}:/usr/bin:/bin`, DISPLAY: ":0", SSH_CONNECTION: "" },
  });
  expect(opened).toBe(true);
  const deadline = Date.now() + 5000;
  while (!existsSync(join(dir, "xdg-open.env")) && Date.now() < deadline) await Bun.sleep(20);
  await Bun.sleep(50);
  const names = seen("xdg-open");
  expect(names).toContain("DISPLAY");
  expect(names).toContain("SPROUTBOAT_ACCOUNT");
  expect(names).not.toContain("SPROUTBOAT_API_TOKEN");
  expect(names).not.toContain("SPROUTBOAT_TOKEN");
});

test("init's package manager and git do not get the Sproutboat key", async () => {
  const io = terminalInitIo("0.0.0");
  expect(await io.run(stub("pm-install"), [], dir)).toBe(0);
  expect((await io.capture(stub("git-check"), [], dir)).code).toBe(0);
  for (const name of ["pm-install", "git-check"]) {
    const names = seen(name);
    expect(names).toContain("SPROUTBOAT_ACCOUNT");
    expect(names).not.toContain("SPROUTBOAT_API_TOKEN");
    expect(names).not.toContain("SPROUTBOAT_TOKEN");
  }
});
