import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UploadSource } from "./host-box";
import { deployToHost, rollbackOnHost, type HostDeployInput } from "./host-deploy";
import { FakeBox, fakeClock, type FakeBuild } from "./host-fake";
import { createHostIo, type Verbosity } from "./host-output";
import { HOST_BUILD_DIR } from "./host-stage";
import {
  ageText,
  bundleRecord,
  commitText,
  gitInfo,
  makeStamp,
  readStamp,
  releaseRecord,
  servingText,
  withCommit,
  withStamp,
  type GitInfo,
} from "./host-stamp";

const CLEAN: GitInfo = { commit: "b4c5d6e", sha: "b4c5d6e1a2b3c4d5e6f708192a3b4c5d6e7f8091", dirty: false };
const SOURCE: UploadSource = {
  buildDir: "/tmp/dist",
  files: ["module.so", "wrangler.jsonc", "build.json"],
  moduleSha: "ab".repeat(32),
};
const BUNDLE = bundleRecord({ main: "worker.js", wrangler: "wrangler.jsonc", sha256: "ef".repeat(32) });
const MIN = 60_000;
const HOUR = 60 * MIN;

describe("how old a release is, in words", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  const ago = (ms: number) => ageText(new Date(now.getTime() - ms), now);
  test("now under a minute, then minutes, hours and days, one day singular", () => {
    expect(ago(0)).toBe("now");
    expect(ago(59_000)).toBe("now");
    expect(ago(MIN)).toBe("1 min ago");
    expect(ago(12 * MIN)).toBe("12 min ago");
    expect(ago(59 * MIN)).toBe("59 min ago");
    expect(ago(HOUR)).toBe("1 h ago");
    expect(ago(3 * HOUR + 40 * MIN)).toBe("3 h ago");
    expect(ago(24 * HOUR)).toBe("1 day ago");
    expect(ago(2 * 24 * HOUR + 5 * HOUR)).toBe("2 days ago");
  });
  test("a time ahead of this clock is now", () => {
    expect(ago(-5 * MIN)).toBe("now");
  });
});

describe("what a stamp says", () => {
  const stamp = makeStamp(CLEAN, new Date("2026-12-14T11:48:00Z"));
  test("the commit, with -dirty for uncommitted changes, and nothing without git", () => {
    expect(commitText(stamp)).toBe("b4c5d6e");
    expect(commitText(makeStamp({ ...CLEAN, dirty: true }, new Date()))).toBe("b4c5d6e-dirty");
    expect(commitText(makeStamp(undefined, new Date()))).toBeUndefined();
    expect(makeStamp(undefined, new Date("2026-12-14T11:48:00Z"))).toEqual({ at: "2026-12-14T11:48:00.000Z" });
  });
  test("a copied line is the release and the commit; a serving line adds the age; a release without a stamp is its id", () => {
    const now = new Date("2026-12-14T12:00:00Z");
    expect(withCommit("20261214T114800Z", stamp)).toBe("20261214T114800Z · b4c5d6e");
    expect(withCommit("20261214T114800Z", makeStamp(undefined, now))).toBe("20261214T114800Z");
    expect(withCommit("20261214T114800Z", undefined)).toBe("20261214T114800Z");
    expect(servingText("20261214T114800Z", stamp, now)).toBe("20261214T114800Z · b4c5d6e · deployed 12 min ago");
    expect(servingText("20261214T114800Z", makeStamp(undefined, new Date("2026-12-14T09:00:00Z")), now)).toBe(
      "20261214T114800Z · deployed 3 h ago",
    );
    expect(servingText("20261214T114800Z", undefined, now)).toBe("20261214T114800Z");
  });
});

describe("build.json with a stamp", () => {
  const stamp = makeStamp({ ...CLEAN, dirty: true }, new Date("2026-12-14T11:48:00Z"));
  const built = `${JSON.stringify({ schema: 1, name: "app", vars: { env: ["A"], baked: {} } }, null, 2)}\n`;

  test("every key sproutd wrote stays, and the stamp is one more, under deploy", () => {
    const stamped = JSON.parse(withStamp(built, stamp));
    expect(stamped).toEqual({ schema: 1, name: "app", vars: { env: ["A"], baked: {} }, deploy: stamp });
    expect(Object.keys(stamped).slice(0, 3)).toEqual(["schema", "name", "vars"]);
  });
  test("stamping again replaces the stamp, and reading it back gives what was written", () => {
    const again = withStamp(withStamp(built, makeStamp(undefined, new Date("2026-01-01T00:00:00Z"))), stamp);
    expect(readStamp(again)).toEqual(stamp);
  });
  test("a build.json without a stamp, with a broken one or that is not JSON has none", () => {
    expect(readStamp(built)).toBeUndefined();
    expect(readStamp('{"deploy":{"commit":"abc"}}')).toBeUndefined();
    expect(readStamp('{"deploy":{"at":"not a time"}}')).toBeUndefined();
    expect(readStamp('{"deploy":"x"}')).toBeUndefined();
    expect(readStamp("not json")).toBeUndefined();
    expect(readStamp("")).toBeUndefined();
  });
  test("the full record: the stamp, then the CLI, sproutd and ABI, then the bundle; reading it back gives the stamp", () => {
    const bundle = bundleRecord({ main: "worker.js", wrangler: "wrangler.jsonc", sha256: "ef".repeat(32) });
    const record = releaseRecord(stamp, { cli: "0.81.0", sproutd: "2026.12.25", abi: "3e9dad53", bundle });
    expect(bundle).toEqual({
      format: 1,
      dir: ".sproutboat/bundle",
      main: "worker.js",
      wrangler: "wrangler.jsonc",
      sha256: "ef".repeat(32),
    });
    const stamped = JSON.parse(withStamp(built, record));
    expect(Object.keys(stamped.deploy)).toEqual(["at", "commit", "sha", "dirty", "cli", "sproutd", "abi", "bundle"]);
    expect(stamped.deploy.bundle).toEqual(bundle);
    expect(readStamp(withStamp(built, record))).toEqual(stamp);
  });
  test("an assets-only release has a null bundle, and a version it could not read is left out", () => {
    const record = releaseRecord(stamp, { cli: "0.81.0", bundle: null });
    expect(record).toEqual({ ...stamp, cli: "0.81.0", bundle: null });
  });
  test("a stamp with no git fields reads back with none", () => {
    expect(readStamp(withStamp(built, makeStamp(undefined, new Date("2026-12-14T11:48:00Z"))))).toEqual({
      at: "2026-12-14T11:48:00.000Z",
    });
  });
});

describe("the commit of a project folder", () => {
  const root = mkdtempSync(join(tmpdir(), "sb-stamp-git-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => {
    const run = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
    return run.stdout.toString().trim();
  };

  test("a folder that is not in a git repository has none", async () => {
    const plain = mkdtempSync(join(tmpdir(), "sb-stamp-nogit-"));
    try {
      expect(await gitInfo(plain)).toBeUndefined();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  test("a clean checkout gives the short and full sha; any change in the project makes it dirty; dist/ does not", async () => {
    const repo = join(root, "repo");
    const app = join(repo, "apps", "web");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "index.ts"), "export default {};\n");
    writeFileSync(join(repo, "README.md"), "x\n");
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "first");
    const sha = git(repo, "rev-parse", "HEAD");
    const clean = await gitInfo(app);
    expect(clean).toEqual({ commit: git(repo, "rev-parse", "--short", "HEAD"), sha, dirty: false });
    mkdirSync(join(app, "dist"));
    writeFileSync(join(app, "dist", "module.so"), "built");
    expect((await gitInfo(app))?.dirty).toBe(false);
    // The local build of deploy --host writes here, in a project that may not ignore .sproutboat/.
    mkdirSync(join(app, HOST_BUILD_DIR), { recursive: true });
    writeFileSync(join(app, HOST_BUILD_DIR, "module.so"), "built");
    expect((await gitInfo(app))?.dirty).toBe(false);
    writeFileSync(join(repo, "README.md"), "changed outside the project\n");
    expect((await gitInfo(app))?.dirty).toBe(false);
    writeFileSync(join(app, "new.ts"), "export {};\n");
    expect((await gitInfo(app))?.dirty).toBe(true);
    rmSync(join(app, "new.ts"));
    expect((await gitInfo(app))?.dirty).toBe(false);
    writeFileSync(join(app, "index.ts"), "export default { changed: true };\n");
    expect(await gitInfo(app)).toMatchObject({ sha, dirty: true });
  });

  test("a repository with no commit yet has none", async () => {
    const empty = join(root, "empty");
    mkdirSync(empty);
    git(empty, "init", "-q");
    expect(await gitInfo(empty)).toBeUndefined();
  });
});

/** `deployToHost` and `rollbackOnHost` against a FakeBox, with a build that writes the stamp like the real ones do. */
function harness(options: { verbosity?: Verbosity } = {}) {
  const box = new FakeBox();
  const clock = fakeClock();
  const lines: string[] = [];
  const io = createHostIo(
    { verbosity: options.verbosity ?? "normal", color: false },
    { out: (line) => lines.push(line), err: (line) => lines.push(line) },
  );
  const base: HostDeployInput = {
    host: "me@box",
    name: "app",
    force: false,
    dryRun: false,
    wait: true,
    probePath: "/",
    required: [],
  };
  const deploy = async (overrides: Partial<HostDeployInput> = {}, kind: FakeBuild = "good") => {
    box.nextBuild = kind;
    return deployToHost(
      { ...base, ...overrides },
      {
        box,
        io,
        clock,
        // As main.ts does: the kit that compiled it and the staged bundle go in beside the stamp.
        build: async (_kit, stamp, _arch, staged) => ({
          ...SOURCE,
          stamp: releaseRecord(stamp, {
            cli: "0.0.0-test",
            sproutd: "2026.12.20",
            abi: "a1",
            bundle: staged?.bundle ?? null,
          }),
        }),
        stage: async () => ({
          source: { buildDir: "/tmp/stage", files: ["wrangler.jsonc", "worker.js", ".sproutboat/bundle"] },
          bundle: BUNDLE,
          dispose: async () => undefined,
        }),
      },
    );
  };
  const rollback = (overrides: { to?: string } = {}) =>
    rollbackOnHost(
      { host: "me@box", name: "app", force: false, wait: true, probePath: "/", ...overrides },
      { box, io, clock },
    );
  return { box, clock, lines, deploy, rollback };
}

describe("a deploy records and prints the commit", () => {
  test("a local build: the copied line, then the live line say the commit; the stamp is what the release carries", async () => {
    const { box, lines, deploy } = harness();
    const done = await deploy({ build: "local", git: CLEAN });
    expect(lines).toEqual([
      "app → me@box (sproutd 2026.12.20)",
      "✓ built            locally · 0.0 s",
      `✓ copied           ${done.release} · b4c5d6e`,
      "✓ health check     5/5 requests ok",
      `✓ live             ${done.release} · b4c5d6e · deployed now`,
    ]);
    expect(box.stamps.get(done.release!)).toEqual({
      at: new Date(Date.parse("2026-12-13T10:00:00Z")).toISOString(),
      commit: "b4c5d6e",
      sha: CLEAN.sha,
      dirty: false,
      cli: "0.0.0-test",
      sproutd: "2026.12.20",
      abi: "a1",
      bundle: BUNDLE,
    });
  });

  test("uncommitted changes are said as -dirty", async () => {
    const { lines, deploy } = harness();
    const done = await deploy({ build: "local", git: { ...CLEAN, dirty: true } });
    expect(lines).toContain(`✓ copied           ${done.release} · b4c5d6e-dirty`);
    expect(lines.at(-1)).toBe(`✓ live             ${done.release} · b4c5d6e-dirty · deployed now`);
  });

  test("no git: no commit anywhere, the time is still recorded and the live line still says now", async () => {
    const { box, lines, deploy } = harness();
    const done = await deploy({ build: "local" });
    expect(lines).toContain(`✓ copied           ${done.release}`);
    expect(lines.at(-1)).toBe(`✓ live             ${done.release} · deployed now`);
    expect(Object.keys(box.stamps.get(done.release!)!)).toEqual(["at", "cli", "sproutd", "abi", "bundle"]);
  });

  test("a build that takes minutes still ends on 'deployed now': the release was made by this run", async () => {
    const { clock, lines, box, deploy } = harness();
    const slow = box.compile.bind(box);
    box.compile = async (input) => {
      await clock.sleep(91_000);
      return slow(input);
    };
    const done = await deploy({ git: CLEAN });
    expect(lines.at(-1)).toBe(`✓ live             ${done.release} · b4c5d6e · deployed now`);
  });

  test("a build on the box is given the stamp to write, and its release line says the commit", async () => {
    const { box, lines, deploy } = harness();
    const done = await deploy({ git: CLEAN });
    expect(box.compiles[0]?.stamp).toMatchObject({ commit: "b4c5d6e", sha: CLEAN.sha, dirty: false, bundle: BUNDLE });
    expect(box.compiles[0]?.bundleSha).toBe(BUNDLE.sha256);
    expect(lines).toContain(`✓ release          ${done.release} · b4c5d6e`);
    expect(lines.at(-1)).toBe(`✓ live             ${done.release} · b4c5d6e · deployed now`);
  });

  test("--verbose adds the full sha, and says when the tree had changes", async () => {
    const loud = harness({ verbosity: "verbose" });
    await loud.deploy({ git: CLEAN });
    expect(loud.lines).toContain(`commit    ${CLEAN.sha}`);
    const dirty = harness({ verbosity: "verbose" });
    await dirty.deploy({ git: { ...CLEAN, dirty: true } });
    expect(dirty.lines).toContain(`commit    ${CLEAN.sha} (with uncommitted changes)`);
    const none = harness({ verbosity: "verbose" });
    await none.deploy({});
    expect(none.lines.some((line) => line.startsWith("commit "))).toBe(false);
  });

  test("-q keeps the last line, with the commit and age on it", async () => {
    const { lines, deploy } = harness({ verbosity: "quiet" });
    const done = await deploy({ git: CLEAN });
    expect(lines).toEqual([`✓ live             ${done.release} · b4c5d6e · deployed now`]);
  });
});

describe("a deploy that is rolled back says which commit serves again, and how old it is", () => {
  const OLD: GitInfo = { commit: "a1b2c3d", sha: "a1b2c3d".padEnd(40, "0"), dirty: false };

  test("the earlier release's commit and age, on the box's own record of it", async () => {
    const { clock, lines, deploy } = harness();
    const first = await deploy({ git: OLD });
    await clock.sleep(12 * MIN + 20_000);
    const bad = await deploy({ git: CLEAN }, "broken");
    expect(bad.status).toBe("rolled_back");
    expect(lines.at(-1)).toBe(`↩ rolled back      serving ${first.release} · a1b2c3d · deployed 12 min ago`);
  });

  test("a rolled-back refusal says it the same way", async () => {
    const { clock, lines, deploy } = harness();
    const first = await deploy({ git: { ...OLD, dirty: true } });
    await clock.sleep(3 * HOUR);
    await deploy({ git: CLEAN }, "refused");
    expect(lines.at(-1)).toBe(`↩ rolled back      serving ${first.release} · a1b2c3d-dirty · deployed 3 h ago`);
  });

  test("an earlier release from before the stamps prints its id and nothing more", async () => {
    const { box, lines, deploy } = harness();
    box.exists = true;
    box.owner = "cli";
    box.releases.set("20261201T000000Z", "good");
    box.current = "20261201T000000Z";
    box.serving = "20261201T000000Z";
    await deploy({ git: CLEAN }, "broken");
    expect(lines.at(-1)).toBe("↩ rolled back      serving 20261201T000000Z");
  });
});

describe("rollback --host says the commit and the age of what it brings back", () => {
  test("the live line of a rollback", async () => {
    const { clock, lines, deploy, rollback } = harness();
    const first = await deploy({ git: { commit: "a1b2c3d", sha: "a1b2c3d".padEnd(40, "0"), dirty: false } });
    await clock.sleep(2 * 24 * HOUR + HOUR);
    await deploy({ git: CLEAN });
    const done = await rollback();
    expect(done.release).toBe(first.release);
    expect(lines.slice(-3)).toEqual([
      `✓ relinked         ${first.release}`,
      "✓ health check     5/5 requests ok",
      `✓ live             ${first.release} · a1b2c3d · deployed 2 days ago`,
    ]);
  });

  test("a rollback the daemon refuses says what serves again, with its commit and age", async () => {
    const { box, clock, lines, deploy, rollback } = harness();
    const first = await deploy({ git: { commit: "a1b2c3d", sha: "a1b2c3d".padEnd(40, "0"), dirty: false } });
    box.releases.set(first.release!, "refused");
    await clock.sleep(5 * MIN);
    const second = await deploy({ git: CLEAN });
    await clock.sleep(5 * MIN);
    const done = await rollback();
    expect(done.status).toBe("rolled_back");
    expect(lines.at(-1)).toBe(`↩ restored         serving ${second.release} · b4c5d6e · deployed 5 min ago`);
  });

  test("a release from before the stamps comes back as its id", async () => {
    const { box, lines, deploy, rollback } = harness();
    box.exists = true;
    box.owner = "cli";
    box.releases.set("20261201T000000Z", "good");
    box.current = "20261201T000000Z";
    box.serving = "20261201T000000Z";
    await deploy({ git: CLEAN });
    await rollback();
    expect(lines.at(-1)).toBe("✓ live             20261201T000000Z");
  });
});
