import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";

const MAIN = join(import.meta.dir, "main.ts");
const cloud = startFakeCloud();
let root: string;

// Loaded before the CLI: Bun.secrets is replaced, or the CLI does not start, so the machine's own keychain is never used.
// `set` never answers and keeps the process alive, as on a Linux server where gnome-keyring asks for a password with no screen.
const PRELOAD = `
const { writeFileSync } = require("node:fs");
const fake = {
  get: async () => null,
  delete: async () => false,
  set: () => {
    writeFileSync(process.env.SB_FAKE_KEYCHAIN_MARK, "set");
    return new Promise(() => setInterval(() => {}, 1_000_000));
  },
};
Bun.secrets = fake;
if (Bun.secrets !== fake) {
  console.error("Bun.secrets was not replaced: not running against the real keychain");
  process.exit(99);
}
Object.defineProperty(process, "platform", { value: "linux" });
`;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-keychain-wait-"));
  await writeFile(join(root, "preload.js"), PRELOAD);
});

afterAll(async () => {
  cloud.stop();
  await rm(root, { recursive: true, force: true });
});

test("login ends after saving to the file when a keychain call never answers", async () => {
  const mark = join(root, "set-called");
  const configDir = join(root, "config");
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      join(root, "preload.js"),
      MAIN,
      "login",
      "--api-url",
      cloud.url,
      "--token",
      FAKE_KEY,
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: root,
        SPROUTBOAT_CONFIG_DIR: configDir,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/bus",
        SB_FAKE_KEYCHAIN_MARK: mark,
        SPROUTBOAT_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
        CI: "",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  // The keychain timeout on Linux is 5 s; a process still running long after it is the bug.
  const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(killer);
  expect(existsSync(mark)).toBe(true);
  expect({ code, signal: child.signalCode }).toEqual({ code: 0, signal: null });
  expect(stdout + stderr).toContain("saved in plain text");
  const stored = await readFile(join(configDir, "sproutboat", "logins.json"), "utf8");
  expect(stored).toContain('"store": "file"');
}, 30_000);
