import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HostError,
  loopbackOf,
  parseAppState,
  parseApps,
  parseCompile,
  parseProbe,
  parseReloadRow,
  sshBox,
} from "./host-box";
import { FAKE_SSH, PROBE_OUTPUT } from "./host-fake";
import { checkHost, openSsh, remoteCommand, shellQuote, sshFailure, SshError } from "./host-ssh";

describe("what the box says about itself", () => {
  test("the probe of a working install", () => {
    expect(parseProbe(PROBE_OUTPUT)).toEqual({
      system: "Linux x86_64",
      installed: true,
      version: "2026.12.13.1",
      apps: "/home/user/.local/share/sproutd/apps",
      state: "/home/user/.local/share/sproutd/state",
      listen: { host: "127.0.0.1", port: 8787 },
      reloadOfOne: true,
      daemonUp: true,
      missingTools: [],
      bin: "/home/user/.local/share/sproutd/current/daemon/bin/sproutd",
      buildRoot: "/home/user/.local/share/sproutd/builds",
      compiler: true,
      systemdRun: true,
      kitCached: false,
      memAvailableMiB: 6925,
      memLimitMiB: 7423,
    });
  });

  test("a serve-only install has no compiler; a box with no cgroup limit or no systemd-run says so", () => {
    const serveOnly = PROBE_OUTPUT.replace("compiler=1", "compiler=0").replace("systemd_run=1", "systemd_run=0");
    expect(parseProbe(serveOnly)).toMatchObject({
      compiler: false,
      systemdRun: false,
    });
    expect(parseProbe(PROBE_OUTPUT.replace("mem_max=7783579648", "mem_max=")).memLimitMiB).toBeUndefined();
    expect(parseProbe(PROBE_OUTPUT.replace("kit_cache=0", "kit_cache=1")).kitCached).toBe(true);
    expect(parseProbe("uname=Linux x86_64\nhas_curl=1\ninstalled=0\n")).toMatchObject({
      compiler: false,
      kitCached: false,
    });
  });

  test("the compile's answer: built, each way it ends without a release, and the tail of sproutd's output", () => {
    expect(parseCompile("exit=0\nsha=abc\nbuild=ok\nlog=sproutd: compiled app in 7 s\nlog=sproutd: app -> /x")).toEqual(
      {
        status: "built",
        sha: "abc",
        log: ["sproutd: compiled app in 7 s", "sproutd: app -> /x"],
      },
    );
    expect(parseCompile("exit=2\nbuild=failed\nlog=refused: kv")).toEqual({
      status: "failed",
      code: 2,
      log: ["refused: kv"],
    });
    expect(parseCompile("build=busy")).toEqual({ status: "busy" });
    expect(parseCompile("build=noscope\nlog=Failed to connect to bus")).toMatchObject({ status: "no_scope" });
    expect(parseCompile("exit=0\nbuild=nomodule")).toMatchObject({
      status: "no_module",
    });
    expect(parseCompile("exit=0\nbuild=changed")).toMatchObject({
      status: "changed",
    });
    expect(() => parseCompile("garbage")).toThrow("answered nothing readable");
  });

  test("an older daemon has no POST /reload/ID: its answer names the route", () => {
    const old = PROBE_OUTPUT.replace(
      /reload_body=.*/,
      'reload_body={"error":"no such route (GET /status, GET /apps, GET /logs/ID, GET /tail/ID, POST /reload)"}',
    );
    expect(parseProbe(old)).toMatchObject({
      daemonUp: true,
      reloadOfOne: false,
    });
  });

  test("a daemon that does not answer, a box with no service, an ARM box and missing tools", () => {
    const down = PROBE_OUTPUT.replace(/status_code=.*/, "status_code=curl: (7) Failed").replace(
      /status_body=.*/,
      "status_body=",
    );
    expect(parseProbe(down)).toMatchObject({
      daemonUp: false,
      reloadOfOne: false,
    });
    expect(parseProbe("uname=Linux x86_64\nhas_curl=1\ninstalled=0\n")).toMatchObject({ installed: false });
    expect(parseProbe("uname=Linux aarch64\n")).toMatchObject({
      system: "Linux aarch64",
      installed: false,
    });
    expect(parseProbe(PROBE_OUTPUT.replace("has_flock=1", "has_flock=0")).missingTools).toEqual(["flock"]);
  });

  test("the folders come from the daemon's own status, the unit is the fallback", () => {
    const moved = PROBE_OUTPUT.replace('"targets":["/home/user/.local/share/sproutd/apps"]', '"targets":["/srv/apps"]');
    expect(parseProbe(moved).apps).toBe("/srv/apps");
  });

  test("where a request goes: loopback, whatever the daemon is bound to", () => {
    expect(loopbackOf("127.0.0.1:8787")).toEqual({
      host: "127.0.0.1",
      port: 8787,
    });
    expect(loopbackOf("0.0.0.0:8080")).toEqual({
      host: "127.0.0.1",
      port: 8080,
    });
    expect(loopbackOf("*:80")).toEqual({ host: "127.0.0.1", port: 80 });
    expect(loopbackOf("[::1]:8787")).toEqual({ host: "[::1]", port: 8787 });
    expect(loopbackOf("nonsense")).toBeUndefined();
  });

  test("an app folder: owner, current, releases, other files and the names of its secrets", () => {
    const state = parseAppState(
      [
        "exists=1",
        "owner=alchemy:shop/prod/api",
        "current=releases/20261213T100000Z",
        "releases=20261213T090000Z,20261213T100000Z,",
        "other=1",
        "secrets=API_KEY,TOKEN,",
      ].join("\n"),
    );
    expect(state).toEqual({
      exists: true,
      owner: "alchemy:shop/prod/api",
      current: "20261213T100000Z",
      currentIsDirectory: false,
      releases: ["20261213T090000Z", "20261213T100000Z"],
      foreign: true,
      releasesOther: [],
      releasesUnreadable: false,
      secrets: ["API_KEY", "TOKEN"],
    });
    expect(parseAppState("exists=0")).toMatchObject({
      exists: false,
      releases: [],
      secrets: [],
    });
    expect(parseAppState("exists=1\ncurrent=../../etc\nreleases=../x,20261213T090000Z").current).toBeUndefined();
    expect(parseAppState("exists=1\nreleases=../x,20261213T090000Z").releases).toEqual(["20261213T090000Z"]);
  });

  test("a current or releases of another shape is kept as found, not dropped", () => {
    expect(parseAppState("exists=1\ncurrent=releases/v1\nreleases=\nreleases_other=v1,v2,")).toMatchObject({
      current: undefined,
      currentOther: "releases/v1",
      releases: [],
      releasesOther: ["v1", "v2"],
    });
    expect(parseAppState("exists=1\ncurrent_is_file=1").currentOther).toBe("a file");
    expect(parseAppState("exists=1\nreleases_unreadable=1").releasesUnreadable).toBe(true);
    expect(parseAppState("exists=1\ncurrent=releases/20261213T100000Z").currentOther).toBeUndefined();
  });

  test("the reload row, and an answer that is not one", () => {
    const row = parseReloadRow(
      'code=200\nbody={"ok":true,"id":"hello","version":"1a2b3c4d5e6f7a8b","result":"deployed","reason":null}',
    );
    expect(row).toEqual({
      id: "hello",
      version: "1a2b3c4d5e6f7a8b",
      result: "deployed",
      reason: undefined,
    });
    expect(parseReloadRow('code=200\nbody={"id":"h","result":"rolled_back","reason":"3 failures"}')).toMatchObject({
      result: "rolled_back",
      reason: "3 failures",
    });
    expect(row.warnings).toBeUndefined();
    expect(() => parseReloadRow('code=404\nbody={"ok":false,"error":"no app with this id"}')).toThrow(
      "HTTP 404): no app with this id",
    );
    expect(() => parseReloadRow("code=\nbody=")).toThrow(HostError);
  });

  test("the reload row's warnings: a refused port is read, a daemon that does not know them is unchanged", () => {
    const refused = parseReloadRow(
      'code=200\nbody={"ok":true,"id":"hello","version":"1a2b3c4d5e6f7a8b","result":"deployed","reason":null,"warnings":[{"kind":"port","port":8788,"reason":"held by app \\"api\\"; app \\"hello\\" cannot have it"}]}',
    );
    expect(refused).toEqual({
      id: "hello",
      version: "1a2b3c4d5e6f7a8b",
      result: "deployed",
      reason: undefined,
      warnings: [{ kind: "port", port: 8788, reason: 'held by app "api"; app "hello" cannot have it' }],
    });
    expect(
      parseReloadRow(
        'code=200\nbody={"id":"h","result":"unchanged","reason":null,"warnings":[{"kind":"port","port":80,"reason":"below 1024"}]}',
      ),
    ).toMatchObject({ result: "unchanged", warnings: [{ kind: "port", port: 80, reason: "below 1024" }] });
    // An empty list, a list that is not one and entries without a kind or a reason mean no warnings.
    for (const warnings of ["[]", '"x"', "{}", '[{"port":1}]', '[{"kind":"port"}]', "[1,null]"])
      expect(
        parseReloadRow(`code=200\nbody={"id":"h","result":"deployed","warnings":${warnings}}`).warnings,
      ).toBeUndefined();
    // A kind this CLI does not know is kept, without a port.
    expect(
      parseReloadRow('code=200\nbody={"id":"h","result":"deployed","warnings":[{"kind":"later","reason":"x"}]}')
        .warnings,
    ).toEqual([{ kind: "later", reason: "x" }]);
    // A real refusal is read as before; its warnings do not turn it into a success.
    expect(
      parseReloadRow(
        'code=200\nbody={"id":"h","result":"refused","reason":"the module did not load","warnings":[{"kind":"port","port":9001,"reason":"y"}]}',
      ),
    ).toMatchObject({ result: "refused", reason: "the module did not load" });
  });

  test("the app list with the probation and rollback fields", () => {
    const rows = parseApps(
      'code=200\nbody=[{"id":"hello","state":"awake","version":"aaaa","hosts":["hello.localhost"],"probation":true,"rolledBackAt":1700000000000,"rolledBackVersion":"bbbb","rolledBackReason":"boom"},{"id":"quiet","version":"cccc","hosts":[],"probation":false,"rolledBackAt":null,"rolledBackVersion":null,"rolledBackReason":null}]',
    );
    expect(rows[0]).toEqual({
      id: "hello",
      version: "aaaa",
      probation: true,
      hosts: ["hello.localhost"],
      rolledBackAt: 1700000000000,
      rolledBackVersion: "bbbb",
      rolledBackReason: "boom",
    });
    expect(rows[1]).toMatchObject({
      id: "quiet",
      rolledBackAt: undefined,
      rolledBackVersion: undefined,
    });
    expect(() => parseApps("code=500\nbody=oops")).toThrow("not JSON");
  });
});

describe("quoting for the remote shell", () => {
  test("a word survives a shell whatever is in it", () => {
    const nasty = `it's $HOME \`id\` "x" ; rm -rf / \\ \n end`;
    const run = Bun.spawnSync(["sh", "-c", `printf '%s' ${shellQuote(nasty)}`]);
    expect(run.stdout.toString()).toBe(nasty);
  });

  test("the command is sh -c with the script and every argument quoted", () => {
    const run = Bun.spawnSync(["sh", "-c", remoteCommand('printf "%s|%s" "$1" "$2"', ["a b", "c'd"])]);
    expect(run.stdout.toString()).toBe("a b|c'd");
  });

  test("a host that ssh would read as an option is refused", () => {
    expect(() => checkHost("-oProxyCommand=touch /tmp/x")).toThrow(SshError);
    expect(() => checkHost("me@box; rm -rf /")).toThrow("not a host ssh can reach");
    for (const ok of ["me@box", "box", "me@192.168.1.5", "me@fe80::1%eth0", "prod_box.example.com", "me@[::1]"])
      expect(checkHost(ok)).toBe(ok);
  });

  test("an ssh failure shows the last lines ssh printed", () => {
    expect(sshFailure("me@box", 255, "banner\nssh: connect to host box port 22: Connection refused\n")).toBe(
      "ssh to me@box failed (exit 255):\n  banner\n  ssh: connect to host box port 22: Connection refused",
    );
  });
});

let dir: string;
let log: string;
let table: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-fake-ssh-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "ssh"), FAKE_SSH);
  chmodSync(join(dir, "bin", "ssh"), 0o755);
  log = join(dir, "ssh.log");
  table = join(dir, "table.json");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const answers = (entries: unknown[]) => {
  writeFileSync(table, JSON.stringify(entries));
  writeFileSync(log, "");
};
const logged = () =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const value: unknown = JSON.parse(line);
      return Array.isArray(value) ? value.map(String) : [];
    });
const fakeSsh = () => join(dir, "bin", "ssh");

describe("the transport over the user's ssh", () => {
  test("one shared connection: a master first, then every command through its socket, after the host", async () => {
    answers([{ match: "uname -s", stdout: "uname=Linux x86_64\n" }]);
    const transport = await openSsh("me@box", { ssh: fakeSsh() });
    const run = await transport.run("echo uname -s", ["x y"]);
    await transport.close();
    expect(run).toEqual({
      code: 0,
      stdout: "uname=Linux x86_64\n",
      stderr: "",
    });
    const [master, command, exit] = logged();
    expect(master!.slice(0, 3)).toEqual(["-M", "-N", "-S"]);
    expect(master).toContain("ControlPersist=120");
    expect(master!.slice(-2)).toEqual(["--", "me@box"]);
    expect(command).toContain("ControlMaster=no");
    expect(command!.slice(-3, -1)).toEqual(["--", "me@box"]);
    expect(command!.at(-1)).toBe(`'sh' '-c' 'echo uname -s' 'sh' 'x y'`);
    expect(exit).toContain("-O");
    expect(exit).toContain("exit");
  });

  test("without connection sharing each command opens its own connection", async () => {
    answers([{ match: "hello", stdout: "hi\n" }]);
    const transport = await openSsh("box", { ssh: fakeSsh(), sharing: false });
    expect((await transport.run("echo hello")).stdout).toBe("hi\n");
    await transport.close();
    const lines = logged();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("-S");
  });

  test("a held session answers with its first line and ends when released", async () => {
    answers([{ match: "flock -n 9", hold: true, stdout: "HELD\n" }]);
    const transport = await openSsh("box", { ssh: fakeSsh(), sharing: false });
    const held = await transport.hold("flock -n 9");
    expect(held.line).toBe("HELD");
    await held.release();
    await transport.close();
    expect(logged()).toContainEqual(["released"]);
  });

  test("the box's lock: held, or a message naming the app and the lock file when another deploy has it", async () => {
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT },
      { match: "flock -n 9", hold: true, stdout: "BUSY\n" },
    ]);
    const transport = await openSsh("box", { ssh: fakeSsh(), sharing: false });
    const box = sshBox(transport);
    await box.probe();
    await expect(box.lock("hello")).rejects.toThrow(
      "another deploy of hello is running on this box (it holds /home/user/.local/share/sproutd/apps/hello/.deploy.lock)",
    );
    await transport.close();
  });

  test("the upload sends a tar of the build's files, the project's assets and the kept bundle, and both sha256s", async () => {
    const build = join(dir, "build");
    const project = join(dir, "project");
    const staged = join(dir, "staged");
    mkdirSync(join(build), { recursive: true });
    mkdirSync(join(project, "public"), { recursive: true });
    mkdirSync(join(staged, ".sproutboat", "bundle"), { recursive: true });
    writeFileSync(join(staged, ".sproutboat", "bundle", "worker.js"), "export default {}");
    writeFileSync(join(staged, ".sproutboat", "bundle", "wrangler.jsonc"), "{}");
    writeFileSync(join(staged, ".sproutboat", "porffor-units"), "not kept");
    writeFileSync(join(build, "module.so"), "so");
    writeFileSync(join(build, "wrangler.jsonc"), "{}");
    writeFileSync(join(build, "build.json"), "{}");
    writeFileSync(join(project, "public", "index.html"), "<p>hi</p>");
    const saved = join(dir, "upload.tar");
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT },
      { match: "tar -xf -", saveStdin: saved, stdout: "uploaded\n" },
    ]);
    const transport = await openSsh("box", { ssh: fakeSsh(), sharing: false });
    const box = sshBox(transport);
    await box.probe();
    await box.upload("hello", "20261213T100000Z", {
      buildDir: build,
      files: ["module.so", "wrangler.jsonc", "build.json"],
      project: { dir: project, paths: ["public"] },
      bundle: { dir: staged, paths: [".sproutboat/bundle"] },
      moduleSha: "cd".repeat(32),
      bundleSha: "ef".repeat(32),
    });
    await transport.close();
    const names = Bun.spawnSync(["tar", "-tf", saved]).stdout.toString().split("\n").filter(Boolean);
    expect(names).toContain("module.so");
    expect(names).toContain("public/index.html");
    expect(names).toContain(".sproutboat/bundle/worker.js");
    expect(names).toContain(".sproutboat/bundle/wrangler.jsonc");
    expect(names.some((name) => name.includes("porffor-units"))).toBe(false);
    expect(names.filter((name) => name.startsWith("._"))).toEqual([]);
    const sent = logged().at(-1)!;
    expect(sent.at(-1)).toContain(
      `'/home/user/.local/share/sproutd/apps' 'hello' '20261213T100000Z' '${"cd".repeat(32)}' '${"ef".repeat(32)}'`,
    );
  });

  test("a build on the box: the project goes up as a tar into the build folder, then one script compiles it", async () => {
    const stage = join(dir, "stage");
    mkdirSync(join(stage, ".sproutboat", "bundle"), { recursive: true });
    writeFileSync(join(stage, "wrangler.jsonc"), "{}");
    writeFileSync(join(stage, "worker.js"), "export default {}");
    writeFileSync(join(stage, ".sproutboat", "bundle", "wrangler.jsonc"), "{}");
    writeFileSync(join(stage, ".sproutboat", "bundle", "worker.js"), "export default {}");
    const saved = join(dir, "stage.tar");
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT },
      {
        match: 'rm -rf "$1/$2"\nd=$1/$2/$3/$2',
        saveStdin: saved,
        stdout: "dir=/b/app/ts/app\n",
      },
      {
        match: "systemd-run --user --scope",
        stdout: "exit=0\nsha=ab\nbuild=ok\nlog=done\n",
      },
      { match: "echo cleaned", stdout: "cleaned\n" },
    ]);
    const transport = await openSsh("box", { ssh: fakeSsh(), sharing: false });
    const box = sshBox(transport);
    await box.probe();
    const where = await box.stage("app", "20261214T100000Z", {
      buildDir: stage,
      files: ["wrangler.jsonc", "worker.js", ".sproutboat/bundle"],
    });
    expect(where).toBe("/b/app/ts/app");
    const names = Bun.spawnSync(["tar", "-tf", saved]).stdout.toString().split("\n").filter(Boolean);
    expect(names).toContain("worker.js");
    expect(names).toContain(".sproutboat/bundle/worker.js");
    const result = await box.compile({
      name: "app",
      release: "20261214T100000Z",
      dir: where,
      capMiB: 2048,
      assets: ["public"],
      stamp: {
        at: "2026-12-14T10:00:00.000Z",
        commit: "b4c5d6e",
        sha: "b4c5d6e".padEnd(40, "0"),
        dirty: false,
        cli: "0.81.0",
        bundle: null,
      },
      bundleSha: "ef".repeat(32),
    });
    expect(result).toEqual({ status: "built", sha: "ab", log: ["done"] });
    await box.cleanBuild("app");
    await transport.close();
    const compile = logged()
      .find((line) => line.at(-1)?.includes("--scope"))!
      .at(-1)!;
    expect(compile).toContain(
      `'/home/user/.local/share/sproutd/apps' 'app' '20261214T100000Z' '/b/app/ts/app' '/home/user/.local/share/sproutd/current/daemon/bin/sproutd' '2048' '/home/user/.local/share/sproutd/builds' '{"at":"2026-12-14T10:00:00.000Z","commit":"b4c5d6e","sha":"b4c5d6e000000000000000000000000000000000","dirty":false,"cli":"0.81.0","bundle":null}' '/home/user/.local/share/sproutd/current/bun/bun' '/home/user/.local/share/sproutd/current/kit/manifest.json' '${"ef".repeat(32)}' 'public'`,
    );
  });

  test("a build script that fails on the box says what it printed", async () => {
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT },
      {
        match: "systemd-run --user --scope",
        code: 70,
        stderr: "cannot lock\n",
      },
    ]);
    const transport = await openSsh("box", { ssh: fakeSsh(), sharing: false });
    const box = sshBox(transport);
    await box.probe();
    await expect(
      box.compile({
        name: "app",
        release: "r",
        dir: "/d",
        capMiB: 1024,
        assets: [],
      }),
    ).rejects.toThrow("the build script failed on the box (exit 70): cannot lock");
    await transport.close();
  });

  test("a failed upload says what the box said", async () => {
    const build = join(dir, "build");
    answers([
      { match: "sproutd.service", stdout: PROBE_OUTPUT },
      {
        match: "tar -xf -",
        code: 65,
        stderr: "module.so changed in transit\n",
      },
    ]);
    const transport = await openSsh("box", { ssh: fakeSsh(), sharing: false });
    const box = sshBox(transport);
    await box.probe();
    await expect(
      box.upload("hello", "20261213T100000Z", {
        buildDir: build,
        files: ["module.so"],
        moduleSha: "00",
      }),
    ).rejects.toThrow("the upload failed on the box (exit 65): module.so changed in transit");
    await transport.close();
  });

  test("a dropped first connection is tried once more; a refused login is not", async () => {
    const flaky = join(dir, "bin", "ssh-flaky");
    const marker = join(dir, "flaky-marker");
    writeFileSync(
      flaky,
      `#!/bin/sh\nif [ ! -e ${marker} ]; then touch ${marker}; echo "kex_exchange_identification: read: Connection reset by peer" >&2; exit 255; fi\nexit 0\n`,
    );
    chmodSync(flaky, 0o755);
    const transport = await openSsh("me@box", { ssh: flaky });
    await transport.close();
    expect(readFileSync(marker, "utf8")).toBe("");
  });

  test("a master that cannot connect fails with ssh's own words", async () => {
    const failing = join(dir, "bin", "ssh-fail");
    writeFileSync(failing, '#!/bin/sh\necho "me@box: Permission denied (publickey)." >&2\nexit 255\n');
    chmodSync(failing, 0o755);
    await expect(openSsh("me@box", { ssh: failing })).rejects.toThrow("Permission denied (publickey)");
  });
});
