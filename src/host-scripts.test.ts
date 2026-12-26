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
import { parseCompile } from "./host-box";
import {
  ABANDON,
  APP_STATE,
  PROBE,
  BUILD_ON_BOX,
  CLEAN_BUILD,
  LOCK,
  READ_BUILD_JSON,
  REMOVE_RELEASES,
  SET_OWNER,
  STAGE_BUILD,
  SWITCH,
  UPLOAD,
} from "./host-scripts";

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
      releasesOther: ["not-a-release"],
      releasesUnreadable: false,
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

describe("reading a current or releases of another shape", () => {
  const read = (name = "shop") => parseAppState(sh(APP_STATE, [apps, name]).stdout);
  const relink = (dir: string, to: string) => {
    rmSync(join(dir, "current"), { force: true });
    symlinkSync(to, join(dir, "current"));
  };

  test_("an absolute, ./ or trailing slash current into releases/ reads as the release it names", () => {
    const dir = app();
    for (const to of [join(dir, "releases", R1), `./releases/${R1}`, `releases/${R1}/`]) {
      relink(dir, to);
      expect(read()).toMatchObject({ current: R1, currentOther: undefined });
    }
  });

  test_("other targets, a file, and releases of other names are reported as found", () => {
    const dir = app();
    mkdirSync(join(dir, "releases", "v1"));
    mkdirSync(join(dir, "releases", `${R1}.tmp`));
    relink(dir, "releases/v1");
    expect(read()).toMatchObject({ currentOther: "releases/v1", releasesOther: ["v1"], releasesUnreadable: false });
    relink(dir, apps);
    expect(read().currentOther).toBe(apps);
    rmSync(join(dir, "current"));
    writeFileSync(join(dir, "current"), "v1");
    expect(read()).toMatchObject({ currentOther: "a file", currentIsDirectory: false });
  });

  test_("releases that is a file, or cannot be listed, is reported", () => {
    const file = join(apps, "file");
    mkdirSync(file);
    writeFileSync(join(file, "releases"), "");
    expect(read("file")).toMatchObject({ releasesUnreadable: true, releases: [] });
    expect(read(app() && "shop").releasesUnreadable).toBe(false);
  });
});

describe("the release upload", () => {
  const tarOf = (files: Record<string, string>) => {
    const from = mkdtempSync(join(tmpdir(), "sb-tar-"));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(from, name, ".."), { recursive: true });
      writeFileSync(join(from, name), text);
    }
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

  test_(
    "a kept bundle is checked against its sha256 like the module, and lands owner-only in .sproutboat/bundle",
    () => {
      const files = { "module.so": "module", ".sproutboat/bundle/worker.js": "bundle" };
      const run = sh(UPLOAD, [apps, "shop", R1, sha("module"), sha("bundle")], tarOf(files));
      expect(run.code).toBe(0);
      const kept = join(apps, "shop", "releases", R1, ".sproutboat", "bundle", "worker.js");
      expect(readFileSync(kept, "utf8")).toBe("bundle");
      expect(lstatSync(kept).mode & 0o077).toBe(0);
      const changed = sh(UPLOAD, [apps, "shop", R2, sha("module"), sha("other")], tarOf(files));
      expect(changed.code).toBe(65);
      expect(changed.stderr).toContain("the bundle changed in transit");
      const missing = sh(UPLOAD, [apps, "shop", R2, sha("module"), sha("bundle")], tarOf({ "module.so": "module" }));
      expect(missing.code).toBe(65);
      expect(missing.stderr).toContain("no .sproutboat/bundle/worker.js");
      expect(readdirSync(join(apps, "shop", "releases"))).toEqual([R1]);
    },
  );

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

describe("the probe's reading of the service unit", () => {
  const unitFor = (lines: string[]) => {
    const config = join(apps, "config");
    mkdirSync(join(config, "systemd", "user"), { recursive: true });
    writeFileSync(join(config, "systemd", "user", "sproutd.service"), `[Service]\n${lines.join("\n")}\n`);
    const run = Bun.spawnSync(["sh", "-c", PROBE], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, XDG_CONFIG_HOME: config, HOME: apps },
    });
    return Object.fromEntries(
      run.stdout
        .toString()
        .split("\n")
        .flatMap((line) =>
          line.includes("=") ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]] : [],
        ),
    );
  };
  const exec =
    "/h/.local/share/sproutd/current/daemon/bin/sproutd serve /h/apps --state /h/state --listen 127.0.0.1:8787";

  test_("a plain unit gives its apps, state and listen address", () => {
    const read = unitFor([`ExecStart=${exec}`]);
    expect(read).toMatchObject({ installed: "1", apps: "/h/apps", state: "/h/state", listen: "127.0.0.1:8787" });
  });

  test_(
    "a unit that resets ExecStart and sets it again (a drop-in folded in) is read by its last line, flags and all",
    () => {
      const read = unitFor([`ExecStart=${exec}`, "ExecStart=", `ExecStart=${exec} --experimental`]);
      expect(read).toMatchObject({ installed: "1", apps: "/h/apps", state: "/h/state", listen: "127.0.0.1:8787" });
      expect(read.bin).toBe("/h/.local/share/sproutd/current/daemon/bin/sproutd");
      expect(unitFor(["ExecStart=", `ExecStart=${exec}`])).toMatchObject({ apps: "/h/apps", state: "/h/state" });
    },
  );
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
    mkdirSync(join(dir, "releases", R1, ".sproutboat", "bundle"), { recursive: true });
    writeFileSync(join(dir, "releases", R1, ".sproutboat", "bundle", "worker.js"), "kept");
    sh(REMOVE_RELEASES, [apps, "shop", R1, "../keep", "", "$(touch hacked)"]);
    expect(existsSync(join(dir, "releases", R1))).toBe(false);
    expect(existsSync(join(dir, "releases", R2))).toBe(true);
    expect(existsSync(join(dir, "keep"))).toBe(true);
    expect(existsSync(join(dir, "hacked"))).toBe(false);
  });

  // apps, name, release, folder, releases, lock, wrote the owner, the owner line from before
  const abandon = (name: string, release: string, flags = "000", wrote = "0", before = "") =>
    sh(ABANDON, [apps, name, release, flags[0]!, flags[1]!, flags[2]!, wrote, before]).stdout.trim();

  test_("abandoning removes the run's release and leaves every other one, with current where it was", () => {
    const dir = app("live");
    mkdirSync(join(dir, "releases", "v1"));
    mkdirSync(join(dir, "releases", `${R1}.1`));
    mkdirSync(join(dir, "releases", `${R1}.1.tmp`));
    expect(abandon("live", `${R1}.1`, "111")).toBe("folder=kept");
    expect(readdirSync(join(dir, "releases")).sort()).toEqual([R1, R2, "v1"]);
    expect(readlinkSync(join(dir, "current"))).toBe(`releases/${R2}`);
  });

  test_("a current that points at the run's release goes with it; an id that is not one removes nothing", () => {
    const dir = app("mine");
    abandon("mine", "..", "000");
    abandon("mine", "", "000");
    expect(readdirSync(join(dir, "releases")).sort()).toEqual([R1, R2]);
    abandon("mine", R2);
    expect(existsSync(join(dir, "current"))).toBe(false);
    expect(readdirSync(join(dir, "releases"))).toEqual([R1]);
  });

  test_(
    "the folder, releases/ and the lock file go only when the run made them, and the folder only when empty",
    () => {
      const made = join(apps, "made");
      mkdirSync(join(made, "releases", R1), { recursive: true });
      writeFileSync(join(made, ".deploy.lock"), "");
      expect(abandon("made", R1, "111")).toBe("folder=removed");
      expect(existsSync(made)).toBe(false);
      const before = join(apps, "before");
      mkdirSync(join(before, "releases"), { recursive: true });
      writeFileSync(join(before, ".deploy.lock"), "");
      expect(abandon("before", R1)).toBe("folder=kept");
      expect(readdirSync(before).sort()).toEqual([".deploy.lock", "releases"]);
      const secrets = join(apps, "secrets");
      mkdirSync(secrets);
      writeFileSync(join(secrets, "secrets.env"), "A=1\n");
      writeFileSync(join(secrets, ".deploy.lock"), "");
      expect(abandon("secrets", "", "111")).toBe("folder=kept");
      expect(readdirSync(secrets)).toEqual(["secrets.env"]);
    },
  );

  test_("an owner line stays unless the run wrote one, and then the earlier line comes back", () => {
    const dir = app("owned");
    writeFileSync(join(dir, ".owner"), "cli\n");
    abandon("owned", R1);
    expect(readFileSync(join(dir, ".owner"), "utf8")).toBe("cli\n");
    abandon("owned", "", "000", "1", "alchemy:shop/prod/api");
    expect(readFileSync(join(dir, ".owner"), "utf8")).toBe("alchemy:shop/prod/api\n");
    abandon("owned", "", "000", "1");
    expect(readFileSync(join(dir, ".owner"), "utf8")).toBe("alchemy:shop/prod/api\n");
    writeFileSync(join(dir, ".owner"), "cli\n");
    abandon("owned", "", "000", "1");
    expect(existsSync(join(dir, ".owner"))).toBe(false);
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
    expect(one.first).toBe("HELD folder releases lock");
    const two = await hold("shop");
    expect(two.first).toBe("BUSY");
    await two.proc.exited;
    one.proc.stdin.end();
    await one.proc.exited;
    const three = await hold("shop");
    expect(three.first).toBe("HELD releases");
    three.proc.kill("SIGKILL");
    await three.proc.exited;
    const four = await hold("shop");
    expect(four.first).toBe("HELD releases");
    four.proc.stdin.end();
    await four.proc.exited;
  });

  test_("a lock on one app does not stop another app", async () => {
    const a = await hold("a");
    const b = await hold("b");
    expect([a.first, b.first]).toEqual(["HELD folder releases lock", "HELD folder releases lock"]);
    a.proc.stdin.end();
    b.proc.stdin.end();
    await Promise.all([a.proc.exited, b.proc.exited]);
  });
});

describe("a build on the box", () => {
  const TS = "20261214T100000Z";
  let root: string;
  let bin: string;
  beforeEach(() => {
    root = join(apps, "builds");
    bin = join(apps, "bin");
    mkdirSync(bin);
  });

  /** A stand-in for `systemd-run --user --scope -p X`: drops its own options and runs the command, like a scope that started. */
  const shim = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  const scope = () =>
    shim(
      "systemd-run",
      'while :; do case $1 in --user|--scope|--quiet) shift ;; -p) shift 2 ;; *) break ;; esac; done\nexec "$@"',
    );
  const sproutd = (body: string) => {
    const path = join(apps, "sproutd");
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };
  /** What `sproutd build DIR --out OUT` writes on success: module.so, the wrangler file and build.json, in OUT. */
  const OK =
    'out=$4; mkdir -p "$out"; echo module > "$out/module.so"; echo "{}" > "$out/build.json"; echo "sproutd: compiled app in 1 s" >&2';

  const BUNDLE = "export default {}";
  const BUNDLE_SHA = new Bun.CryptoHasher("sha256").update(BUNDLE).digest("hex");
  const stage = () => {
    const from = mkdtempSync(join(tmpdir(), "sb-stage-"));
    mkdirSync(join(from, ".sproutboat", "bundle"), { recursive: true });
    for (const at of [from, join(from, ".sproutboat", "bundle")]) {
      writeFileSync(join(at, "wrangler.jsonc"), '{"main":"worker.js"}');
      writeFileSync(join(at, "worker.js"), BUNDLE);
    }
    const files = ["wrangler.jsonc", "worker.js", ".sproutboat/bundle"];
    const tar = Bun.spawnSync(["tar", "-cf", "-", "-C", from, ...files], { stdout: "pipe" });
    rmSync(from, { recursive: true, force: true });
    const run = sh(STAGE_BUILD, [root, "app", TS], new Uint8Array(tar.stdout));
    expect(run.code).toBe(0);
    return run.stdout.trim().replace("dir=", "");
  };
  const build = (dir: string, command: string, ...assets: string[]) => buildWith(dir, command, "", assets);
  /** The stamp is JSON that goes under `deploy` in the release's build.json; the box's bun does it (here, this bun). */
  const buildWith = (
    dir: string,
    command: string,
    stamp: string,
    assets: string[],
    bun = process.execPath,
    kit = { manifest: "", bundleSha: BUNDLE_SHA },
  ) => {
    const args = [apps, "app", TS, dir, command, "1024", root, stamp, bun, kit.manifest, kit.bundleSha];
    const run = Bun.spawnSync(["sh", "-c", BUILD_ON_BOX, "sh", ...args, ...assets], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
  };
  const releases = () => readdirSync(join(apps, "app", "releases")).sort();

  test_("the project is unpacked into <root>/NAME/TS/NAME, owner-only, and an earlier build of the app is gone", () => {
    mkdirSync(join(root, "app", "20200101T000000Z"), { recursive: true });
    const dir = stage();
    expect(dir).toBe(join(root, "app", TS, "app"));
    expect(readdirSync(dir).sort()).toEqual([".sproutboat", "worker.js", "wrangler.jsonc"]);
    expect(readdirSync(join(root, "app"))).toEqual([TS]);
    expect(lstatSync(dir).mode & 0o077).toBe(0);
  });

  test_(
    "a compile that works: the assets are copied in, the folder is renamed into place and the sha256 is printed",
    () => {
      scope();
      const dir = stage();
      mkdirSync(join(dir, "static", "img"), { recursive: true });
      writeFileSync(join(dir, "static", "img", "a.txt"), "asset");
      const run = build(dir, sproutd(OK), "static/img");
      expect(run.code).toBe(0);
      expect(parseCompile(run.stdout)).toEqual({
        status: "built",
        sha: new Bun.CryptoHasher("sha256").update("module\n").digest("hex"),
        log: ["sproutd: compiled app in 1 s"],
      });
      expect(releases()).toEqual([TS]);
      expect(readFileSync(join(apps, "app", "releases", TS, "static", "img", "a.txt"), "utf8")).toBe("asset");
      expect(lstatSync(join(apps, "app", "releases", TS)).mode & 0o077).toBe(0);
    },
  );

  test_(
    "the stamp goes into build.json under deploy, the keys sproutd wrote stay, and the module is the one that was built",
    () => {
      scope();
      const stamp = JSON.stringify({
        at: "2026-12-14T12:48:00.000Z",
        commit: "b4c5d6e",
        sha: "b4c5d6e".padEnd(40, "0"),
        dirty: true,
      });
      const okWithKeys =
        'out=$4; mkdir -p "$out"; echo module > "$out/module.so"; echo \'{"schema":1,"name":"app","vars":{"env":[],"baked":{}}}\' > "$out/build.json"';
      const run = buildWith(stage(), sproutd(okWithKeys), stamp, []);
      expect(parseCompile(run.stdout)).toMatchObject({ status: "built" });
      expect(run.stdout).not.toContain("stamp=failed");
      const written = JSON.parse(readFileSync(join(apps, "app", "releases", TS, "build.json"), "utf8"));
      expect(written).toEqual({
        schema: 1,
        name: "app",
        vars: { env: [], baked: {} },
        deploy: JSON.parse(stamp),
      });
      expect(readdirSync(join(apps, "app", "releases", TS)).sort()).toEqual([".sproutboat", "build.json", "module.so"]);
    },
  );

  test_(
    "the release keeps the staged bundle and wrangler file, owner-only, and build.json says which kit built it",
    () => {
      scope();
      const manifest = join(apps, "manifest.json");
      writeFileSync(manifest, JSON.stringify({ version: "2026.12.25", abi: "3e9dad53", files: {} }));
      const record = { at: "2026-12-25T12:00:00.000Z", cli: "0.81.0", bundle: { format: 1, sha256: BUNDLE_SHA } };
      const run = buildWith(stage(), sproutd(OK), JSON.stringify(record), [], process.execPath, {
        manifest,
        bundleSha: BUNDLE_SHA,
      });
      expect(parseCompile(run.stdout)).toMatchObject({ status: "built" });
      expect(run.stdout).not.toContain("stamp=");
      const release = join(apps, "app", "releases", TS);
      const kept = join(release, ".sproutboat", "bundle");
      expect(readdirSync(kept).sort()).toEqual(["worker.js", "wrangler.jsonc"]);
      expect(readFileSync(join(kept, "worker.js"), "utf8")).toBe(BUNDLE);
      expect(lstatSync(join(kept, "worker.js")).mode & 0o077).toBe(0);
      expect(lstatSync(kept).mode & 0o077).toBe(0);
      const written = JSON.parse(readFileSync(join(release, "build.json"), "utf8"));
      expect(written.deploy).toEqual({
        at: record.at,
        cli: "0.81.0",
        sproutd: "2026.12.25",
        abi: "3e9dad53",
        bundle: record.bundle,
      });
      expect(Object.keys(written.deploy)).toEqual(["at", "cli", "sproutd", "abi", "bundle"]);
    },
  );

  test_("a kit manifest that cannot be read leaves sproutd and abi out, and says so", () => {
    scope();
    const record = { at: "2026-12-25T12:00:00.000Z", cli: "0.81.0", bundle: null };
    const run = buildWith(stage(), sproutd(OK), JSON.stringify(record), [], process.execPath, {
      manifest: "/nonexistent/manifest.json",
      bundleSha: "",
    });
    expect(parseCompile(run.stdout)).toMatchObject({ status: "built", record: "partial" });
    const written = JSON.parse(readFileSync(join(apps, "app", "releases", TS, "build.json"), "utf8"));
    expect(written.deploy).toEqual(record);
    expect(existsSync(join(apps, "app", "releases", TS, ".sproutboat"))).toBe(false);
  });

  test_("a kept bundle that is not the one sent is not a release", () => {
    scope();
    const run = buildWith(stage(), sproutd(OK), "", [], process.execPath, { manifest: "", bundleSha: "00".repeat(32) });
    expect(parseCompile(run.stdout)).toMatchObject({ status: "bundle_changed" });
    expect(releases()).toEqual([]);
  });

  test_("a box that cannot stamp (no bun) still has the release, and says so", () => {
    scope();
    const run = buildWith(stage(), sproutd(OK), '{"at":"2026-12-14T12:48:00.000Z"}', [], "/nonexistent/bun");
    expect(run.stdout).toContain("stamp=failed");
    expect(parseCompile(run.stdout)).toMatchObject({ status: "built", record: "failed" });
    expect(releases()).toEqual([TS]);
    expect(readFileSync(join(apps, "app", "releases", TS, "build.json"), "utf8")).toBe("{}\n");
  });

  test_("reading a release's build.json answers its text, and nothing for a release without one or a bad name", () => {
    scope();
    buildWith(stage(), sproutd(OK), '{"at":"2026-12-14T12:48:00.000Z"}', []);
    expect(sh(READ_BUILD_JSON, [apps, "app", TS]).stdout).toContain("deploy");
    expect(sh(READ_BUILD_JSON, [apps, "app", "20200101T000000Z"]).stdout).toBe("");
    expect(sh(READ_BUILD_JSON, [apps, "app", "../x"]).stdout).toBe("");
  });

  test_("a compile that exits 2 or is killed leaves no release and no .tmp, and says which", () => {
    scope();
    const dir = stage();
    const refused = build(dir, sproutd("echo 'refused: kv' >&2; exit 2"));
    expect(parseCompile(refused.stdout)).toEqual({ status: "failed", code: 2, log: ["refused: kv"] });
    const killed = build(dir, sproutd("kill -9 $$"));
    expect(parseCompile(killed.stdout)).toMatchObject({ status: "failed", code: 137 });
    expect(releases()).toEqual([]);
  });

  test_("a compile that exits 0 and writes no module is not a release", () => {
    scope();
    const run = build(stage(), sproutd("mkdir -p $4"));
    expect(parseCompile(run.stdout)).toMatchObject({ status: "no_module" });
    expect(releases()).toEqual([]);
  });

  test_("a scope that cannot start is told apart from a compile that failed", () => {
    shim("systemd-run", 'echo "Failed to connect to user scope bus" >&2; exit 1');
    const run = build(stage(), sproutd(OK));
    expect(parseCompile(run.stdout)).toEqual({ status: "no_scope", log: ["Failed to connect to user scope bus"] });
    expect(releases()).toEqual([]);
  });

  test_("a box-wide build lock that does not free up is busy", () => {
    scope();
    shim("flock", "exit 1");
    expect(parseCompile(build(stage(), sproutd(OK)).stdout)).toEqual({ status: "busy" });
  });

  test_("an asset path that leaves the project, or is the kept folder, is refused before anything runs", () => {
    scope();
    for (const path of ["../etc", ".sproutboat", ".sproutboat/bundle"]) {
      const run = build(stage(), sproutd(OK), path);
      expect(run.code).toBe(64);
      expect(run.stdout).toBe("");
    }
  });

  test_("the leftovers of an earlier killed build are removed, and the clean-up removes the build folder", () => {
    scope();
    mkdirSync(join(apps, "app", "releases", "20200101T000000Z.tmp"), { recursive: true });
    const dir = stage();
    build(dir, sproutd(OK));
    expect(releases()).toEqual([TS]);
    expect(sh(CLEAN_BUILD, [root, "app"]).stdout).toContain("cleaned");
    expect(existsSync(join(root, "app"))).toBe(false);
  });
});
