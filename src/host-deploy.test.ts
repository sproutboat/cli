import { describe, expect, test } from "bun:test";
import { BuildFailed, HostError, Reported, type UploadSource } from "./host-box";
import {
  chooseRollbackTarget,
  compareReleases,
  deployToHost,
  listOnHost,
  ownerCheck,
  probeTarget,
  refuseBox,
  releaseId,
  releasesToRemove,
  rollbackOnHost,
  type HostDeployInput,
  type HostOutcome,
} from "./host-deploy";
import { createHostIo, type Verbosity } from "./host-output";
import { FakeBox, fakeClock, GOOD_INFO, PORT_WARNING, type FakeBuild } from "./host-fake";

const SOURCE: UploadSource = {
  buildDir: "/tmp/dist",
  files: ["module.so", "wrangler.jsonc", "build.json"],
  moduleSha: "ab".repeat(32),
};

/** The lines a run prints, in order, with the symbols and no colour: what a terminal without NO_COLOR shows, minus the paint. */
function setup(verbosity: Verbosity = "normal") {
  const box = new FakeBox();
  const clock = fakeClock();
  const lines: string[] = [];
  const io = createHostIo(
    { verbosity, color: false },
    { out: (line) => lines.push(line), err: (line) => lines.push(line) },
  );
  const builds: string[] = [];
  const archs: string[] = [];
  const input: HostDeployInput = {
    host: "me@box",
    name: "app",
    force: false,
    dryRun: false,
    wait: true,
    probePath: "/",
    build: "local",
    required: [],
  };
  const deploy = async (kind: FakeBuild = "good", overrides: Partial<HostDeployInput> = {}) => {
    box.nextBuild = kind;
    clock.sleep(60_000);
    return deployToHost(
      { ...input, ...overrides },
      {
        box,
        io,
        clock,
        build: async (kit, _stamp, arch) => {
          builds.push(kit);
          archs.push(arch);
          return SOURCE;
        },
      },
    );
  };
  const rollback = async (overrides: { to?: string; force?: boolean } = {}) => {
    await clock.sleep(60_000);
    return rollbackOnHost(
      {
        host: input.host,
        name: input.name,
        force: false,
        wait: true,
        probePath: "/",
        ...overrides,
      },
      { box, io, clock },
    );
  };
  return { box, clock, lines, builds, archs, deploy, rollback, io };
}

const kinds = (box: FakeBox) => box.calls.map((call) => call.split(" ")[0]);

describe("the box has to be one a deploy can go to", () => {
  test("an x86-64 and an arm64 box are deployable, and refuseBox says which; 32-bit ARM is refused", () => {
    expect(refuseBox(GOOD_INFO, "me@box", true)).toBe("x64");
    expect(refuseBox({ ...GOOD_INFO, system: "Linux aarch64" }, "me@box", true)).toBe("arm64");
    expect(refuseBox({ ...GOOD_INFO, system: "Linux arm64" }, "me@box", true)).toBe("arm64");
    expect(() => refuseBox({ ...GOOD_INFO, system: "Linux armv7l" }, "me@box", true)).toThrow(
      "sproutd runs on Linux x86-64 and arm64 only, and me@box is Linux armv7l",
    );
  });

  test("another system, no service, a missing tool, no daemon and an old daemon each say what to do", () => {
    expect(() => refuseBox({ ...GOOD_INFO, system: "Darwin arm64" }, "h", true)).toThrow(
      "Linux x86-64 and arm64 only, and h is Darwin arm64",
    );
    expect(() => refuseBox({ ...GOOD_INFO, system: "FreeBSD amd64" }, "h", true)).toThrow(
      "Linux x86-64 and arm64 only",
    );
    expect(() => refuseBox({ ...GOOD_INFO, installed: false }, "h", true)).toThrow(
      "install.sh | sh\n  sproutd service install",
    );
    expect(() => refuseBox({ ...GOOD_INFO, missingTools: ["flock"] }, "h", true)).toThrow("lacks flock");
    expect(() => refuseBox({ ...GOOD_INFO, daemonUp: false }, "h", true)).toThrow("systemctl --user status sproutd");
    expect(() => refuseBox({ ...GOOD_INFO, reloadOfOne: false }, "h", true)).toThrow("cannot reload one app");
  });

  test("the version is needed only when no --kit says which kit to build with", () => {
    expect(() => refuseBox({ ...GOOD_INFO, version: undefined }, "h", true)).toThrow("pass --kit");
    expect(() => refuseBox({ ...GOOD_INFO, version: undefined }, "h", false)).not.toThrow();
  });

  test("on 32-bit ARM nothing else happens: no lock, no build, no copy", async () => {
    const { box, deploy, builds } = setup();
    box.info = { ...GOOD_INFO, system: "Linux armv7l" };
    await expect(deploy()).rejects.toThrow("Linux x86-64 and arm64 only");
    expect(box.calls).toEqual(["probe"]);
    expect(builds).toEqual([]);
  });

  test("an arm64 box gets a module built for arm64; an x86-64 box for x64", async () => {
    const arm = setup();
    arm.box.info = { ...GOOD_INFO, system: "Linux aarch64", version: "2026.12.23" };
    expect((await arm.deploy()).status).toBe("deployed");
    expect(arm.builds).toEqual(["2026.12.23"]);
    expect(arm.archs).toEqual(["arm64"]);
    const x64 = setup();
    expect((await x64.deploy()).status).toBe("deployed");
    expect(x64.archs).toEqual(["x64"]);
  });

  test("a local build for an arm64 box with a kit from before 2026.12.18 is refused before the lock", async () => {
    const { box, deploy, builds } = setup();
    box.info = { ...GOOD_INFO, system: "Linux aarch64", version: "2026.12.23" };
    await expect(deploy("good", { kit: "2026.12.14" })).rejects.toThrow(
      "me@box is Linux aarch64: sproutd 2026.12.14 has no Linux arm64 build",
    );
    expect(box.calls).toEqual(["probe"]);
    expect(builds).toEqual([]);
    // A kit directory is checked by the build itself (its manifest says what it links for).
    const dir = setup();
    dir.box.info = { ...GOOD_INFO, system: "Linux aarch64", version: "2026.12.23" };
    expect((await dir.deploy("good", { kit: "/opt/kits/2026.12.14" })).status).toBe("deployed");
    expect(dir.archs).toEqual(["arm64"]);
  });

  test("a rollback on an arm64 box only relinks: nothing is built", async () => {
    const { box, deploy, rollback, builds } = setup();
    box.info = { ...GOOD_INFO, system: "Linux aarch64", version: "2026.12.23" };
    await deploy();
    await deploy();
    expect((await rollback()).status).toBe("deployed");
    expect(builds).toHaveLength(2);
  });
});

describe("who owns an app", () => {
  const state = (over: Partial<Parameters<typeof ownerCheck>[0]>) => ({
    exists: true,
    currentIsDirectory: false,
    releases: [],
    releasesOther: [],
    releasesUnreadable: false,
    foreign: false,
    secrets: [],
    ...over,
  });
  const who = { host: "me@box", name: "app", force: false };

  test("a new app, an empty folder with secrets and our own marker are ours", () => {
    expect(ownerCheck(state({ exists: false }), who)).toBe("write");
    expect(ownerCheck(state({ secrets: ["TOKEN"] }), who)).toBe("write");
    expect(ownerCheck(state({ owner: "cli", releases: ["20261213T100000Z"] }), who)).toBe("keep");
  });

  test("an Alchemy app stops with the stack and stage, and --force takes it over", () => {
    const owned = state({ owner: "alchemy:shop/prod/api" });
    expect(() => ownerCheck(owned, who)).toThrow(
      "app on me@box was deployed by Alchemy (shop/prod); use that, or --force to take it over",
    );
    expect(ownerCheck(owned, { ...who, force: true })).toBe("write");
  });

  test("a folder with files and no marker is not ours until --force", () => {
    const unknown = state({ foreign: true });
    expect(() => ownerCheck(unknown, who)).toThrow("no record of who deployed them");
    expect(ownerCheck(unknown, { ...who, force: true })).toBe("write");
    expect(() => ownerCheck(state({ releases: ["20261213T100000Z"] }), who)).toThrow("no record");
  });

  test("a marker we do not know names itself", () => {
    expect(() => ownerCheck(state({ owner: "kamal" }), who)).toThrow('was deployed by "kamal"');
  });
});

describe("deploy", () => {
  test("a first deploy: checks, then build, copy, owner, switch, reload, watch", async () => {
    const { box, deploy, builds, lines } = setup();
    const outcome = await deploy();
    expect(outcome).toMatchObject({ status: "deployed", exitCode: 0 });
    expect(builds).toEqual(["2026.12.20"]);
    expect(kinds(box).slice(0, 9)).toEqual([
      "probe",
      "appState",
      "lock",
      "appState",
      "upload",
      "setOwner",
      "switchTo",
      "reload",
      "apps",
    ]);
    expect(box.owner).toBe("cli");
    expect(box.current).toBe(outcome.release);
    expect(lines.at(-1)).toBe(`✓ live             ${outcome.release} · deployed now`);
    expect(box.openLocks).toBe(0);
  });

  test("the kit is the box's version unless --kit says another", async () => {
    const { deploy, builds } = setup();
    await deploy("good", { kit: "/kits/dev" });
    expect(builds).toEqual(["/kits/dev"]);
  });

  test("a second deploy leaves the owner alone and the first release as the way back", async () => {
    const { box, deploy } = setup();
    const first = await deploy();
    box.calls.length = 0;
    const second = await deploy();
    expect(kinds(box)).not.toContain("setOwner");
    expect(box.current).toBe(second.release);
    expect([...box.releases.keys()]).toEqual([first.release!, second.release!]);
  });

  test("probes the app with its own host and route prefix, and sends at most 5 requests", async () => {
    const { box, deploy } = setup();
    box.hosts = ["example.com/api"];
    await deploy();
    await deploy();
    expect(box.requests.length).toBeLessThanOrEqual(10);
    expect(box.requests.at(-1)).toEqual({ host: "example.com", path: "/api/" });
  });

  test("a build that throws is rolled back by the daemon and current goes back; the exit is 1", async () => {
    const { box, deploy, lines } = setup();
    const first = await deploy();
    const bad = await deploy("broken");
    expect(bad).toMatchObject({ status: "rolled_back", exitCode: 1 });
    expect(box.current).toBe(first.release);
    expect(box.serving).toBe(first.release);
    expect(box.releases.has(bad.release!)).toBe(false);
    expect(lines.at(-2)).toBe("✗ health check     3/3 requests failed");
    expect(lines.at(-1)).toBe(`↩ rolled back      serving ${first.release}`);
    expect(box.openLocks).toBe(0);
  });

  test("a module the daemon refuses to load is relinked the same way, and says it was refused", async () => {
    const { box, deploy, lines } = setup();
    const first = await deploy();
    const bad = await deploy("refused");
    expect(bad).toMatchObject({ status: "rolled_back", exitCode: 1 });
    expect(box.current).toBe(first.release);
    expect(lines.slice(-3)).toEqual([
      "✗ reload           the daemon refused the module",
      "  the module did not load: abi_rejected",
      `↩ rolled back      serving ${first.release}`,
    ]);
  });

  test("an app with assets on a service without --experimental: the daemon's words, then what to do about it, then the way back", async () => {
    const { box, deploy, lines } = setup();
    const first = await deploy();
    const bad = await deploy("assets");
    expect(bad).toMatchObject({ status: "rolled_back", exitCode: 1 });
    expect(box.current).toBe(first.release);
    expect(lines.slice(-4)).toEqual([
      "✗ reload           the daemon refused the module",
      expect.stringContaining("`assets` is only partly served"),
      expect.stringMatching(/^  the service on this box runs without --experimental.*systemd drop-in.*"Static assets"/),
      `↩ rolled back      serving ${first.release}`,
    ]);
  });

  test("the assets hint is for assets: a services refusal for the same flag gets the daemon's words only", async () => {
    const { deploy, lines } = setup();
    const first = await deploy();
    await deploy("services");
    expect(lines.slice(-3)).toEqual([
      "✗ reload           the daemon refused the module",
      expect.stringContaining("`services` is only partly served"),
      `↩ rolled back      serving ${first.release}`,
    ]);
  });

  test("a first deploy the daemon refuses leaves no folder behind", async () => {
    const { box, deploy } = setup();
    const outcome = await deploy("refused");
    expect(outcome.status).toBe("rolled_back");
    expect(box.calls).toContain("abandon");
    expect(box.current).toBeUndefined();
    expect(box.exists).toBe(false);
  });

  test("a first deploy that answers 500 has no earlier version to go back to: it says so and exits 1", async () => {
    const { box, deploy, lines } = setup();
    const outcome = await deploy("broken");
    expect(outcome).toMatchObject({ status: "failing", exitCode: 1 });
    expect(box.current).toBe(outcome.release);
    expect(lines.slice(-2)).toEqual([
      "✗ health check     5/5 requests failed",
      "! no rollback      no earlier release to go back to",
    ]);
  });

  test("the same module again is unchanged, not an error", async () => {
    const { box, deploy } = setup();
    await deploy();
    box.nextBuild = "good";
    const again = await deploy();
    expect(again.exitCode).toBe(0);
    expect(["deployed", "unchanged"]).toContain(again.status);
  });

  test("--no-wait sends no request and reads no verdict after the reload", async () => {
    const { box, deploy } = setup();
    await deploy("good", { wait: false });
    expect(box.calls).not.toContain("request");
    expect(box.calls).not.toContain("apps");
  });

  test("7 deploys leave 5 releases, the live one among them", async () => {
    const { box, deploy } = setup();
    let last: string | undefined;
    for (let n = 0; n < 7; n += 1) last = (await deploy()).release;
    expect(box.releases.size).toBe(5);
    expect(box.releases.has(last!)).toBe(true);
    expect(box.current).toBe(last);
  });

  test("an app of another tool stops before anything is built or copied; --force takes it over", async () => {
    const { box, deploy, builds } = setup();
    box.exists = true;
    box.owner = "alchemy:shop/prod/api";
    await expect(deploy()).rejects.toThrow("deployed by Alchemy (shop/prod); use that, or --force");
    expect(builds).toEqual([]);
    expect(kinds(box)).not.toContain("upload");
    expect(box.owner).toBe("alchemy:shop/prod/api");
    expect(box.openLocks).toBe(0);
    await deploy("good", { force: true });
    expect(box.owner).toBe("cli");
  });

  test("required secrets that are not on the box stop the deploy, by name, before the build", async () => {
    const { box, deploy, builds } = setup();
    box.secrets = ["TOKEN"];
    await expect(deploy("good", { required: ["TOKEN", "API_KEY", "DB_URL"] })).rejects.toThrow(
      "The following required secrets have not been set: API_KEY, DB_URL. Put NAME=value lines in /home/u/.local/share/sproutd/apps/app/secrets.env on the box",
    );
    expect(builds).toEqual([]);
    box.secrets = ["TOKEN", "API_KEY", "DB_URL"];
    expect((await deploy("good", { required: ["TOKEN", "API_KEY", "DB_URL"] })).exitCode).toBe(0);
  });

  test("--dry-run checks the box and the secrets, builds and copies nothing, and leaves no folder", async () => {
    const { box, deploy, builds, lines } = setup();
    const outcome = await deploy("good", {
      dryRun: true,
      required: ["MISSING"],
    });
    expect(outcome.status).toBe("dry_run");
    expect(builds).toEqual([]);
    expect(kinds(box)).not.toContain("upload");
    expect(lines.at(-2)).toBe("! secrets          missing MISSING");
    expect(lines.at(-1)).toBe("✓ dry run          nothing built or copied");
    expect(box.calls).not.toContain("lock");
    expect(box.calls).not.toContain("abandon");
  });

  test("a current that is a directory is refused", async () => {
    const { box, deploy } = setup();
    box.exists = true;
    box.currentIsDirectory = true;
    await expect(deploy()).rejects.toThrow("current is a directory");
  });

  test("an app name that could leave the folder is refused before the box is asked", async () => {
    const { box, deploy } = setup();
    await expect(deploy("good", { name: "../etc" })).rejects.toThrow("cannot be an app folder");
    expect(box.calls).toEqual([]);
  });

  test("a failure after the switch relinks, drops the new release and lets the error through; the lock is freed", async () => {
    const { box, deploy } = setup();
    const first = await deploy();
    box.failOn = "reload";
    await expect(deploy()).rejects.toThrow("reload failed");
    expect(box.current).toBe(first.release);
    expect(box.releases.size).toBe(1);
    expect(box.openLocks).toBe(0);
  });
});

describe("an app folder this CLI cannot read", () => {
  const cases: Array<[string, (box: FakeBox) => void, string]> = [
    [
      "a current link to a release of another name",
      (box) => {
        box.currentOther = "releases/v1";
        box.releasesOther = ["v1", "v2"];
      },
      'found: current points at "releases/v1"; releases/ holds v1, v2',
    ],
    [
      "a current link to a folder outside",
      (box) => void (box.currentOther = "/srv/live"),
      'current points at "/srv/live"',
    ],
    ["releases of other names and no current", (box) => void (box.releasesOther = ["v1"]), "found: releases/ holds v1"],
    ["releases that cannot be listed", (box) => void (box.releasesUnreadable = true), "releases is not a folder"],
  ];

  for (const [what, plant, found] of cases) {
    for (const flags of [{}, { force: true }, { dryRun: true }, { dryRun: true, force: true }]) {
      test(`${what} is refused and nothing is touched (${Object.keys(flags).join(" ") || "no flags"})`, async () => {
        const { box, deploy, builds } = setup();
        box.exists = true;
        plant(box);
        await expect(deploy("good", flags)).rejects.toThrow(found);
        expect(kinds(box)).toEqual(["probe", "appState"]);
        expect(builds).toEqual([]);
      });
    }
  }

  test("the message says where, who owns it and what to do, without offering --force", async () => {
    const { box, deploy } = setup();
    box.exists = true;
    box.owner = "alchemy:shop/prod/api";
    box.currentOther = "releases/v1";
    const error = await deploy().then(
      () => "",
      (caught: Error) => caught.message,
    );
    expect(error).toContain("/home/u/.local/share/sproutd/apps/app on me@box");
    expect(error).toContain("alchemy:shop/prod/api");
    expect(error).toContain("releases/20261213T100000Z");
    expect(error).toContain("deploy under another name");
    expect(error).toContain("run this again with --force.");
    expect(error).not.toContain("use that, or --force");
  });

  test("other names beside a current this CLI reads are left alone and the deploy goes on", async () => {
    const { box, deploy } = setup();
    await deploy();
    box.releasesOther = ["backup"];
    expect((await deploy()).exitCode).toBe(0);
  });

  test("a rollback is refused too, before the lock", async () => {
    const { box, rollback } = setup();
    box.exists = true;
    box.owner = "cli";
    box.currentOther = "releases/v1";
    box.releases.set("20261213T100000Z", "good");
    await expect(rollback({ to: "20261213T100000Z" })).rejects.toThrow('current points at "releases/v1"');
    expect(kinds(box)).toEqual(["probe", "appState"]);
  });
});

describe("--dry-run changes nothing on the box", () => {
  test("it takes no lock and calls nothing that writes, for a new app and for a deployed one", async () => {
    const { box, deploy } = setup();
    await deploy("good", { dryRun: true });
    expect(box.calls).toEqual(["probe", "appState"]);
    expect(box.exists).toBe(false);
    await deploy();
    box.calls = [];
    await deploy("good", { dryRun: true });
    expect(box.calls).toEqual(["probe", "appState"]);
  });
});

describe("what a stopped run removes", () => {
  test("a release and a current link that this run did not make stay", async () => {
    const { box, deploy } = setup();
    box.onUpload = () => {
      box.releases.set("v1", "good");
      box.current = "v1";
      throw new HostError("the upload failed");
    };
    await expect(deploy()).rejects.toThrow("the upload failed");
    expect(box.current).toBe("v1");
    expect([...box.releases.keys()]).toEqual(["v1"]);
  });

  test("it names the release, the folder and the lock file it made, and no owner marker before one is written", async () => {
    const { box, deploy } = setup();
    box.failOn = "upload";
    await expect(deploy()).rejects.toThrow("upload failed");
    expect(box.abandoned).toEqual([
      { folder: true, releases: true, lock: true, release: expect.stringMatching(/^\d{8}T\d{6}Z$/) },
    ]);
  });

  test("a first deploy the daemon refuses puts the earlier owner line back", async () => {
    const { box, deploy, lines } = setup();
    box.exists = true;
    box.owner = "alchemy:shop/prod/api";
    box.secrets = ["TOKEN"];
    expect((await deploy("refused", { force: true })).status).toBe("rolled_back");
    expect(box.owner).toBe("alchemy:shop/prod/api");
    expect(box.releases.size).toBe(0);
    expect(lines.at(-1)).toBe("↩ rolled back      release removed");
  });
});

describe("a port the daemon refused", () => {
  const PORT_LINE = `! port 8788 refused: ${PORT_WARNING.reason}`;

  test("a first deploy keeps the release: the port is a warning, the app is live by hostname", async () => {
    const { box, deploy, lines } = setup();
    const outcome = await deploy("port");
    expect(outcome).toMatchObject({ status: "deployed", exitCode: 0 });
    expect(box.current).toBe(outcome.release);
    expect(box.serving).toBe(outcome.release);
    expect(box.exists).toBe(true);
    expect(box.calls).not.toContain("abandon");
    expect(lines).toContain(PORT_LINE);
    expect(lines.some((line) => line.startsWith("✗") || line.startsWith("↩"))).toBe(false);
    expect(lines.at(-1)).toBe(`✓ live             ${outcome.release} · deployed now`);
    expect(box.openLocks).toBe(0);
  });

  test("the warning comes before the health check, and a later deploy keeps the earlier release as the way back", async () => {
    const { box, deploy, lines } = setup();
    const first = await deploy();
    const second = await deploy("port");
    expect(second).toMatchObject({ status: "deployed", exitCode: 0 });
    expect(box.current).toBe(second.release);
    expect(box.releases.has(first.release!)).toBe(true);
    expect(lines.slice(-3, -1)).toEqual([PORT_LINE, "✓ health check     5/5 requests ok"]);
  });

  test("it is said again when the same build is deployed and nothing changed: unchanged, still with the warning", async () => {
    const { box, deploy, lines } = setup();
    await deploy("port");
    lines.length = 0;
    box.serving = box.current;
    const again = await deploy("port");
    expect(again.exitCode).toBe(0);
    expect(lines).toContain(PORT_LINE);
  });

  test("a module the daemon really refuses is still a failure, and a port warning on its row is not printed", async () => {
    const { box, deploy, lines } = setup();
    const first = await deploy();
    const bad = await deploy("refused");
    expect(bad).toMatchObject({ status: "rolled_back", exitCode: 1 });
    expect(box.current).toBe(first.release);
    expect(lines.some((line) => line.startsWith("! port"))).toBe(false);
    expect(lines.at(-3)).toBe("✗ reload           the daemon refused the module");
  });

  test("-q keeps its rule: it hides the warnings and prints the last line of a deploy", async () => {
    const quiet = setup("quiet");
    await quiet.deploy("port");
    expect(quiet.lines.some((line) => line.startsWith("! port"))).toBe(false);
    expect(quiet.lines).toHaveLength(1);
  });

  test("the rollback of a release whose port is refused says so too", async () => {
    const { box, deploy, rollback, lines } = setup();
    const first = await deploy("port");
    await deploy();
    lines.length = 0;
    const outcome = await rollback({ to: first.release });
    expect(outcome).toMatchObject({ status: "deployed", exitCode: 0 });
    expect(box.current).toBe(first.release);
    expect(lines).toContain(PORT_LINE);
  });
});

describe("rollback", () => {
  test("goes to the release before the live one and reports the version", async () => {
    const { box, deploy, rollback, lines } = setup();
    const first = await deploy();
    await deploy();
    const outcome = await rollback();
    expect(outcome).toMatchObject({
      status: "deployed",
      exitCode: 0,
      release: first.release,
    });
    expect(box.current).toBe(first.release);
    expect(lines.slice(-3)).toEqual([
      `✓ relinked         ${first.release}`,
      "✓ health check     5/5 requests ok",
      `✓ live             ${first.release}`,
    ]);
  });

  test("--to names the release, and says what the box has when it is not there", async () => {
    const { box, deploy, rollback } = setup();
    const first = await deploy();
    await deploy();
    await deploy();
    await rollback({ to: first.release });
    expect(box.current).toBe(first.release);
    await expect(rollback({ to: "20200101T000000Z" })).rejects.toThrow("there is no release 20200101T000000Z");
    await expect(rollback({ to: first.release })).rejects.toThrow("serves already");
  });

  test("the oldest release has nothing before it", async () => {
    const { deploy, rollback } = setup();
    await deploy();
    await expect(rollback()).rejects.toThrow("oldest release");
  });

  test("an app that is not on the box, or belongs to another tool, is not touched", async () => {
    const { box, rollback } = setup();
    box.exists = false;
    await expect(rollback()).rejects.toThrow("app is not on me@box");
    box.exists = true;
    box.owner = "alchemy:shop/prod/api";
    box.releases.set("20261213T100000Z", "good");
    box.releases.set("20261213T110000Z", "good");
    box.current = "20261213T110000Z";
    await expect(rollback()).rejects.toThrow("deployed by Alchemy");
    expect(kinds(box)).not.toContain("switchTo");
    expect((await rollback({ force: true })).exitCode).toBe(0);
  });

  test("a release the daemon rejects sends current back to the one that served, and exits 1", async () => {
    const { box, deploy, rollback, lines } = setup();
    const first = await deploy("refused");
    expect(first.status).toBe("rolled_back");
    const a = await deploy();
    box.releases.set("20200101T000000Z", "refused");
    const b = await deploy();
    const outcome = await rollback({ to: "20200101T000000Z" });
    expect(outcome).toMatchObject({ status: "rolled_back", exitCode: 1 });
    expect(box.current).toBe(b.release);
    expect(a.release).not.toBe(b.release);
    expect(lines.slice(-4)).toEqual([
      "✓ relinked         20200101T000000Z",
      "✗ reload           the daemon refused the module",
      "  the module did not load: abi_rejected",
      `↩ restored         serving ${b.release}`,
    ]);
  });

  test("--list prints the releases, oldest first, the live one marked", async () => {
    const { box, deploy, io, lines } = setup();
    const first = await deploy();
    const second = await deploy();
    lines.length = 0;
    expect(await listOnHost({ host: "me@box", name: "app" }, { box, io })).toEqual([first.release!, second.release!]);
    expect(lines).toEqual([`  ${first.release}`, `* ${second.release}`]);
  });
});

describe("the small rules", () => {
  test("release ids sort as the time they were made, and a second in the same second gets .N", () => {
    const now = new Date("2026-12-13T10:45:00.789Z");
    expect(releaseId(now, [])).toBe("20261213T104500Z");
    expect(releaseId(now, ["20261213T104500Z"])).toBe("20261213T104500Z.1");
    expect(releaseId(now, ["20261213T104500Z", "20261213T104500Z.1"])).toBe("20261213T104500Z.2");
    const ids = ["20261213T104500Z.10", "20261213T104500Z.2", "20261213T104500Z", "20261213T104459Z"];
    expect(ids.sort(compareReleases)).toEqual([
      "20261213T104459Z",
      "20261213T104500Z",
      "20261213T104500Z.2",
      "20261213T104500Z.10",
    ]);
  });

  test("pruning keeps the newest N and whatever current and the previous release point at", () => {
    const all = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"].map((id) => `2026121${id.slice(1)}T000000Z`);
    expect(releasesToRemove(all, [all[6], all[1]], 5)).toEqual([all[0]]);
    expect(releasesToRemove(all, [all[6], all[0]], 5)).toEqual([all[1]]);
    expect(releasesToRemove(all.slice(0, 3), [all[2]], 5)).toEqual([]);
  });

  test("rollback targets", () => {
    const ids = ["20261213T100000Z", "20261213T110000Z", "20261213T120000Z"];
    expect(chooseRollbackTarget(ids, ids[2])).toBe(ids[1]);
    expect(chooseRollbackTarget(ids, ids[1])).toBe(ids[0]);
    expect(() => chooseRollbackTarget(ids, undefined)).toThrow(HostError);
    expect(() => chooseRollbackTarget(ids, "20990101T000000Z")).toThrow("not a release of this tool");
  });

  test("the probe goes to the first route host with its prefix, or to name.localhost", () => {
    expect(probeTarget(undefined, "shop", "/")).toEqual({
      host: "shop.localhost",
      path: "/",
    });
    const app = { id: "shop", probation: false, hosts: ["shop.example.com"] };
    expect(probeTarget(app, "shop", "/health")).toEqual({
      host: "shop.example.com",
      path: "/health",
    });
    expect(probeTarget({ ...app, hosts: ["example.com/api/"] }, "shop", "/health")).toEqual({
      host: "example.com",
      path: "/api/health",
    });
  });
});

describe("what it prints", () => {
  /** A deploy, a deploy of a broken build (rolled back), a good one, and a rollback, against the same fake box. */
  async function transcript(verbosity: Verbosity) {
    const { deploy, rollback, lines } = setup(verbosity);
    const marks: Record<string, string[]> = {};
    const take = async (name: string, run: () => Promise<HostOutcome>) => {
      lines.length = 0;
      await run();
      marks[name] = [...lines];
    };
    await take("first", () => deploy());
    await take("rolledBack", () => deploy("broken"));
    await take("second", () => deploy());
    await take("rollback", () => rollback());
    return marks;
  }

  test("the default is one status line per step, aligned, and the last line says what is live", async () => {
    const out = await transcript("normal");
    const [live] = out.first!.slice(-1);
    expect(out.first).toEqual([
      "app → me@box (sproutd 2026.12.20)",
      "✓ built            locally · 0.0 s",
      expect.stringMatching(/^✓ copied {11}\d{8}T\d{6}Z$/),
      "✓ health check     5/5 requests ok",
      live!,
    ]);
    expect(live).toMatch(/^✓ live {13}\d{8}T\d{6}Z · deployed now$/);
    expect(out.rolledBack).toEqual([
      "app → me@box (sproutd 2026.12.20)",
      "✓ built            locally · 0.0 s",
      expect.stringMatching(/^✓ copied {11}\d{8}T\d{6}Z$/),
      "✗ health check     3/3 requests failed",
      expect.stringMatching(/^↩ rolled back {6}serving \d{8}T\d{6}Z$/),
    ]);
    expect(out.rollback).toEqual([
      "app → me@box (sproutd 2026.12.20)",
      expect.stringMatching(/^✓ relinked {9}\d{8}T\d{6}Z$/),
      "✓ health check     5/5 requests ok",
      expect.stringMatching(/^✓ live {13}\d{8}T\d{6}Z$/),
    ]);
  });

  test("no line of the default has a sentence, a semicolon or the daemon's own wording", async () => {
    const out = await transcript("normal");
    for (const line of Object.values(out).flat()) {
      expect(line).not.toContain(";");
      expect(line).not.toContain("after the deploy");
      expect(line).not.toContain("run it");
      expect(line).not.toMatch(/\. /);
    }
  });

  test("--verbose adds the box, the app, the copy and the probe, with the daemon's reason and the right plural", async () => {
    const out = await transcript("verbose");
    expect(out.first).toContain("box       me@box: sproutd 2026.12.20, Linux x86_64");
    expect(out.first).toContain("app       app (new)");
    expect(out.first).toContainEqual(
      expect.stringMatching(/^copy {6}releases\/\d{8}T\d{6}Z \(module.so, wrangler.jsonc, build.json\)$/),
    );
    expect(out.first).toContain("probe     5 requests to app.localhost/");
    expect(out.rolledBack).toContainEqual(expect.stringMatching(/^app {7}app \(1 release, serving /));
    expect(out.rolledBack).toContain("daemon    3 of the first 3 requests failed, 0 s after the deploy");
    expect(out.second).toContainEqual(expect.stringMatching(/^app {7}app \(1 release, serving /));
    expect(out.rollback).toContainEqual(expect.stringMatching(/^from {6}\d{8}T\d{6}Z$/));
    for (const line of Object.values(out).flat()) expect(line).not.toContain("1 releases");
  });

  test("--verbose keeps every status line the default has", async () => {
    const quiet = await transcript("normal");
    const loud = await transcript("verbose");
    for (const name of Object.keys(quiet))
      for (const line of quiet[name]!.filter((l) => /^[✓✗↩!-] /.test(l))) expect(loud[name]).toContain(line);
  });

  test("-q prints the errors and the last line only", async () => {
    const out = await transcript("quiet");
    expect(out.first).toEqual([expect.stringMatching(/^✓ live {13}\d{8}T\d{6}Z · deployed now$/)]);
    expect(out.rolledBack).toEqual([
      "✗ health check     3/3 requests failed",
      expect.stringMatching(/^↩ rolled back {6}serving \d{8}T\d{6}Z$/),
    ]);
    expect(out.rollback).toEqual([expect.stringMatching(/^✓ live {13}\d{8}T\d{6}Z$/)]);
  });

  test("-q keeps the why line of a refusal", async () => {
    const { deploy, lines } = setup("quiet");
    await deploy();
    lines.length = 0;
    await deploy("refused");
    expect(lines).toEqual([
      "✗ reload           the daemon refused the module",
      "  the module did not load: abi_rejected",
      expect.stringMatching(/^↩ rolled back {6}serving /),
    ]);
  });

  test("a failed build is a ✗ line and the lines that say why, with the exit code the build had", async () => {
    const { box, io, clock, lines } = setup("normal");
    const run = (error: BuildFailed) =>
      deployToHost(
        {
          host: "me@box",
          name: "app",
          force: false,
          dryRun: false,
          wait: true,
          probePath: "/",
          build: "local",
          required: [],
        },
        {
          box,
          io,
          clock,
          build: async () => {
            throw error;
          },
        },
      );
    const failure = run(new BuildFailed("handler: needs a default export", ["bindings: no such binding"], 2));
    await expect(failure).rejects.toBeInstanceOf(Reported);
    await expect(failure).rejects.toHaveProperty("exitCode", 2);
    expect(lines).toEqual([
      "app → me@box (sproutd 2026.12.20)",
      "✗ built            locally: handler: needs a default export",
      "  bindings: no such binding",
    ]);
    expect(box.calls).not.toContain("upload");
    expect(box.openLocks).toBe(0);
  });

  test("--no-wait says the health check was skipped", async () => {
    const { deploy, lines } = setup();
    await deploy("good", { wait: false });
    expect(lines.slice(-2)).toEqual(["- health check     skipped", expect.stringMatching(/^✓ live {13}/)]);
  });

  test("taking over an app is a warning line and the deploy goes on", async () => {
    const { box, deploy, lines } = setup();
    box.exists = true;
    box.owner = "alchemy:shop/prod/api";
    await deploy("good", { force: true });
    expect(lines).toContain("! takeover         from alchemy:shop/prod/api");
  });

  test("a run with one failed probe out of five keeps the version and warns", async () => {
    const { box, deploy, lines } = setup();
    await deploy();
    const original = box.request.bind(box);
    let n = 0;
    box.request = async (host, path) => ((n += 1) === 2 ? 500 : original(host, path));
    await deploy();
    expect(lines).toContain("! health check     1/5 requests failed");
    expect(lines.at(-1)).toStartWith("✓ live");
  });
});
