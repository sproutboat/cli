/**
 * `bun scripts/sproutd-bun-lanes.ts CLI KIT_BUN NEWEST_BUN`: needs sproutd installed here with its user service running.
 * In three PATH lanes (KIT_BUN, NEWEST_BUN, no bun), build --target sproutd and deploy --host --build local must run the kit
 * on its own Bun, and the deployed app must answer. `ssh` is a stand-in that runs the remote command here.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [cliArg, kitBunArg, newestArg] = process.argv.slice(2);
if (!cliArg || !kitBunArg || !newestArg) {
  console.error("usage: bun scripts/sproutd-bun-lanes.ts CLI KIT_BUN NEWEST_BUN");
  process.exit(2);
}
const cli = resolve(cliArg);
const versionOf = (bun: string) => spawnSync(bun, ["--version"], { encoding: "utf8" }).stdout.trim();
const failures: string[] = [];
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok" : "FAIL"}: ${what}${ok || detail === "" ? "" : `\n${detail.slice(-3000)}`}`);
  if (!ok) failures.push(what);
};

const home = homedir();
const unit = join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "systemd/user/sproutd.service");
if (!existsSync(unit))
  throw new Error(`no sproutd service unit at ${unit}: install sproutd and run sproutd service install first`);
const execStart = readFileSync(unit, "utf8").match(/^ExecStart=(.+)$/m)?.[1] ?? "";
const listen = execStart.match(/--listen (\S+)/)?.[1] ?? "";
const sproutd = execStart.split(" ")[0]!;
const kitVersion = spawnSync(sproutd, ["--version"], { encoding: "utf8" })
  .stdout.trim()
  .replace(/^sproutd /, "");
const kitBunVersion = versionOf(kitBunArg);
console.log(
  `box: sproutd ${kitVersion} listening on ${listen}; kit Bun ${kitBunVersion}; newest Bun ${versionOf(newestArg)}`,
);
if (!/^\d{4}\.\d{2}\.\d{2}/.test(kitVersion) || listen === "") throw new Error(`could not read the box: ${execStart}`);

const work = mkdtempSync(join(tmpdir(), "sproutd-bun-lanes-"));
const shim = join(work, "ssh-bin");
mkdirSync(shim);
// Stands in for ssh to this machine: the master and its exit succeed, a command runs here under a login-like PATH.
writeFileSync(
  join(shim, "ssh"),
  `#!/bin/sh
for a in "$@"; do case $a in -M|-O) exit 0 ;; esac; done
while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done
shift 2
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
exec sh -c "$*"
`,
);
chmodSync(join(shim, "ssh"), 0o755);
const pathWithoutBun = (process.env.PATH ?? "")
  .split(":")
  .filter((dir) => dir && !existsSync(join(dir, "bun")))
  .join(":");

const lanes = [
  { name: "kit-bun", bun: resolve(kitBunArg), source: "path" },
  { name: "newest", bun: resolve(newestArg), source: "download" },
  { name: "none", bun: undefined, source: "download" },
];
try {
  for (const lane of lanes) {
    const path = [shim, ...(lane.bun ? [dirname(lane.bun)] : []), pathWithoutBun].join(":");
    const onPath = Bun.which("bun", { PATH: path });
    check(
      `lane ${lane.name}: the bun on PATH is ${lane.bun ?? "none"}`,
      onPath === (lane.bun ?? null),
      `found ${onPath}`,
    );
    const laneDir = join(work, lane.name);
    const app = join(laneDir, `bunlane-${lane.name}`);
    mkdirSync(join(app, "src"), { recursive: true });
    const name = `bunlane-${lane.name}`;
    writeFileSync(
      join(app, "wrangler.jsonc"),
      JSON.stringify({ name, main: "src/index.js", compatibility_date: "2026-11-18" }),
    );
    writeFileSync(
      join(app, "src/index.js"),
      `export default { fetch() { return new Response("lane ${lane.name}"); } };\n`,
    );
    const env = {
      ...process.env,
      PATH: path,
      SPROUTBOAT_TOOLCHAIN_CACHE: join(laneDir, "toolchain"),
      NO_COLOR: "1",
    };
    delete env.SPROUTBOAT_KIT_BUN;
    const kitBunLine = new RegExp(`kit Bun\\s+${kitBunVersion.replaceAll(".", "\\.")} \\(${lane.source}: `);

    const build = spawnSync(cli, ["build", "--target", "sproutd", "--kit", kitVersion, "--verbose", app], {
      env,
      encoding: "utf8",
      maxBuffer: 64 << 20,
    });
    const buildOut = build.stdout + build.stderr;
    check(
      `lane ${lane.name}: build --target sproutd`,
      build.status === 0 && existsSync(join(app, "dist/module.so")),
      buildOut,
    );
    check(
      `lane ${lane.name}: build ran the kit on Bun ${kitBunVersion} (${lane.source})`,
      kitBunLine.test(buildOut),
      buildOut,
    );
    rmSync(join(app, "dist"), { recursive: true, force: true });
    rmSync(join(laneDir, "toolchain"), { recursive: true, force: true });

    const deploy = spawnSync(cli, ["deploy", "--host", "localbox", "--build", "local", "--verbose", app], {
      env,
      encoding: "utf8",
      maxBuffer: 64 << 20,
    });
    const deployOut = deploy.stdout + deploy.stderr;
    check(`lane ${lane.name}: deploy --host --build local`, deploy.status === 0, deployOut);
    check(
      `lane ${lane.name}: deploy ran the kit on Bun ${kitBunVersion} (${lane.source})`,
      kitBunLine.test(deployOut),
      deployOut,
    );
    let answer = "";
    for (let attempt = 0; attempt < 30 && answer !== `lane ${lane.name}`; attempt++) {
      answer = await fetch(`http://${listen}/`, { headers: { Host: `${name}.localhost:${listen.split(":").pop()}` } })
        .then((r) => r.text())
        .catch(() => "");
      if (answer !== `lane ${lane.name}`) await Bun.sleep(1000);
    }
    check(
      `lane ${lane.name}: the deployed app answers through the daemon`,
      answer === `lane ${lane.name}`,
      `answered: ${answer}`,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (failures.length > 0) {
  console.log(`sproutd Bun lanes: ${failures.length} failed`);
  process.exit(1);
}
console.log("sproutd Bun lanes: every lane built and deployed on the kit's Bun");
