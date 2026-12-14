import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAppState } from "./host-box";
import { ABANDON, APP_STATE, LOCK, REMOVE_RELEASES, SET_OWNER, SWITCH, UPLOAD } from "./host-scripts";

// These run the real scripts with `sh` against a temp folder. They need what a box has (GNU mv -T, flock, sha256sum).
const linux = process.platform === "linux";
const test_ = linux ? test : test.skip;

let apps: string;
beforeEach(() => {
  apps = mkdtempSync(join(tmpdir(), "sb-host-scripts-"));
});
afterEach(() => rmSync(apps, { recursive: true, force: true }));

const sh = (script: string, args: string[], stdin?: Uint8Array) => {
  const run = Bun.spawnSync(["sh", "-c", script, "sh", ...args], { stdin, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
};

const R1 = "20261213T100000Z";
const R2 = "20261213T110000Z";

function app(name = "shop") {
  const dir = join(apps, name);
  mkdirSync(join(dir, "releases", R1), { recursive: true });
  mkdirSync(join(dir, "releases", R2), { recursive: true });
  writeFileSync(join(dir, "releases", R1, "module.so"), "one");
  writeFileSync(join(dir, "releases", R2, "module.so"), "two");
  symlinkSync(`releases/${R2}`, join(dir, "current"));
  return dir;
}

describe("reading an app folder", () => {
  test_("owner, current, releases, foreign files and the names (never the values) of the secrets", () => {
    const dir = app();
    writeFileSync(join(dir, ".owner"), "alchemy:shop/prod/api\n");
    writeFileSync(join(dir, "secrets.env"), "API_KEY=hunter2\nexport TOKEN=abc\n# NOTE=x\nBAD LINE\n");
    writeFileSync(join(dir, ".dev.vars"), "DB_URL=postgres://u:p@h/d\n");
    mkdirSync(join(dir, "releases", "not-a-release"));
    const run = sh(APP_STATE, [apps, "shop"]);
    expect(run.stdout).not.toContain("hunter2");
    expect(run.stdout).not.toContain("postgres");
    expect(parseAppState(run.stdout)).toEqual({
      exists: true,
      owner: "alchemy:shop/prod/api",
      current: R2,
      currentIsDirectory: false,
      releases: [R1, R2],
      foreign: false,
      secrets: ["API_KEY", "DB_URL", "TOKEN"],
    });
    writeFileSync(join(dir, "module.so"), "flat");
    expect(parseAppState(sh(APP_STATE, [apps, "shop"]).stdout).foreign).toBe(true);
  });

  test_("a missing folder, and a current that is a directory", () => {
    expect(parseAppState(sh(APP_STATE, [apps, "nope"]).stdout).exists).toBe(false);
    const dir = join(apps, "plain");
    mkdirSync(join(dir, "current"), { recursive: true });
    expect(parseAppState(sh(APP_STATE, [apps, "plain"]).stdout).currentIsDirectory).toBe(true);
  });
});

describe("the release upload", () => {
  const tarOf = (files: Record<string, string>) => {
    const from = mkdtempSync(join(tmpdir(), "sb-tar-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(from, name), text);
    const run = Bun.spawnSync(["tar", "-cf", "-", "-C", from, ...Object.keys(files)], { stdout: "pipe" });
    rmSync(from, { recursive: true, force: true });
    return new Uint8Array(run.stdout);
  };
  const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

  test_("unpacks into releases/TS, checks module.so against the sha256 and renames it into place, owner-only", () => {
    const run = sh(UPLOAD, [apps, "shop", R1, sha("module")], tarOf({ "module.so": "module", "build.json": "{}" }));
    expect(run.code).toBe(0);
    const dir = join(apps, "shop", "releases", R1);
    expect(readdirSync(dir).sort()).toEqual(["build.json", "module.so"]);
    expect(lstatSync(dir).mode & 0o077).toBe(0);
    expect(lstatSync(join(dir, "module.so")).mode & 0o077).toBe(0);
  });

  test_("a module that is not the one sent leaves no release behind", () => {
    const run = sh(UPLOAD, [apps, "shop", R1, sha("other")], tarOf({ "module.so": "module" }));
    expect(run.code).toBe(65);
    expect(run.stderr).toContain("changed in transit");
    expect(readdirSync(join(apps, "shop", "releases"))).toEqual([]);
  });

  test_("an upload without a module.so, and leftovers of an earlier killed upload", () => {
    mkdirSync(join(apps, "shop", "releases", "20200101T000000Z.tmp"), { recursive: true });
    const run = sh(UPLOAD, [apps, "shop", R1, sha("x")], tarOf({ "build.json": "{}" }));
    expect(run.code).toBe(65);
    expect(readdirSync(join(apps, "shop", "releases"))).toEqual([]);
  });
});

describe("switching current", () => {
  test_("a relative link by rename, and it says what it pointed at", () => {
    const dir = app();
    const run = sh(SWITCH, [apps, "shop", R1]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`previous=releases/${R2}`);
    expect(readlinkSync(join(dir, "current"))).toBe(`releases/${R1}`);
    expect(existsSync(join(dir, ".current.new"))).toBe(false);
    expect(readFileSync(join(dir, "current", "module.so"), "utf8")).toBe("one");
  });

  test_("a first switch has no previous, and a release that is not there is refused with current untouched", () => {
    const dir = app();
    rmSync(join(dir, "current"));
    expect(sh(SWITCH, [apps, "shop", R1]).stdout).toContain("previous=\n");
    const missing = sh(SWITCH, [apps, "shop", "20990101T000000Z"]);
    expect(missing.code).toBe(66);
    expect(readlinkSync(join(dir, "current"))).toBe(`releases/${R1}`);
  });
});

describe("the small ones", () => {
  test_("the owner marker is written by rename, owner-only", () => {
    const dir = app();
    expect(sh(SET_OWNER, [apps, "shop", "cli"]).code).toBe(0);
    expect(readFileSync(join(dir, ".owner"), "utf8")).toBe("cli\n");
    expect(lstatSync(join(dir, ".owner")).mode & 0o077).toBe(0);
  });

  test_("removing releases takes only names that are release ids", () => {
    const dir = app();
    mkdirSync(join(dir, "keep"));
    sh(REMOVE_RELEASES, [apps, "shop", R1, "../keep", "", "$(touch hacked)"]);
    expect(existsSync(join(dir, "releases", R1))).toBe(false);
    expect(existsSync(join(dir, "releases", R2))).toBe(true);
    expect(existsSync(join(dir, "keep"))).toBe(true);
    expect(existsSync(join(dir, "hacked"))).toBe(false);
  });

  test_("abandoning keeps another tool's owner marker and a folder with secrets in it", () => {
    const dir = app("alchemy-app");
    writeFileSync(join(dir, ".owner"), "alchemy:shop/prod/api\n");
    sh(ABANDON, [apps, "alchemy-app"]);
    expect(readFileSync(join(dir, ".owner"), "utf8")).toBe("alchemy:shop/prod/api\n");
    const mine = app("mine");
    writeFileSync(join(mine, ".owner"), "cli\n");
    writeFileSync(join(mine, "secrets.env"), "A=1\n");
    sh(ABANDON, [apps, "mine"]);
    expect(readdirSync(mine).sort()).toEqual(["secrets.env"]);
    const empty = join(apps, "empty");
    mkdirSync(empty);
    writeFileSync(join(empty, ".deploy.lock"), "");
    sh(ABANDON, [apps, "empty"]);
    expect(existsSync(empty)).toBe(false);
  });
});

describe("the lock", () => {
  async function hold(name: string) {
    const proc = Bun.spawn(["sh", "-c", LOCK, "sh", apps, name], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const reader = proc.stdout.getReader();
    const first = new TextDecoder().decode((await reader.read()).value).trim();
    return { proc, first };
  }

  test_("one holder at a time; BUSY for the second; free when the holder's stdin closes or it dies", async () => {
    const one = await hold("shop");
    expect(one.first).toBe("HELD");
    const two = await hold("shop");
    expect(two.first).toBe("BUSY");
    await two.proc.exited;
    one.proc.stdin.end();
    await one.proc.exited;
    const three = await hold("shop");
    expect(three.first).toBe("HELD");
    three.proc.kill("SIGKILL");
    await three.proc.exited;
    const four = await hold("shop");
    expect(four.first).toBe("HELD");
    four.proc.stdin.end();
    await four.proc.exited;
  });

  test_("a lock on one app does not stop another app", async () => {
    const a = await hold("a");
    const b = await hold("b");
    expect([a.first, b.first]).toEqual(["HELD", "HELD"]);
    a.proc.stdin.end();
    b.proc.stdin.end();
    await Promise.all([a.proc.exited, b.proc.exited]);
  });
});
