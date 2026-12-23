import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNewer, releaseOf, updateHint } from "./update-check";

const SB = "node_modules/@sproutboat/cli-darwin-arm64/bin/sproutboat";

describe("updateHint", () => {
  const cases: Array<[string, string, string]> = [
    ["npx", `/Users/a/.npm/_npx/4f1c9b/${SB}`, "npx sproutboat@latest"],
    ["bunx", `/private/tmp/bunx-501-sproutboat@latest/${SB}`, "bunx sproutboat@latest"],
    ["pnpm dlx", `/Users/a/Library/Caches/pnpm/dlx/db2e/mxo/${SB}`, "pnpm dlx sproutboat@latest"],
    ["pnpm dlx on Linux", `/home/a/.cache/pnpm/dlx/db2e/mxo/${SB}`, "pnpm dlx sproutboat@latest"],
    ["yarn dlx", `/tmp/xfs-1a2b/dlx-4242/${SB}`, "yarn dlx sproutboat@latest"],
    ["npm global", `/usr/local/lib/node_modules/sproutboat/${SB}`, "npm i -g sproutboat@latest"],
    [
      "npm global under nvm",
      `/home/a/.nvm/versions/node/v22.1.0/lib/node_modules/sproutboat/${SB}`,
      "npm i -g sproutboat@latest",
    ],
    ["bun global", `/Users/a/.bun/install/global/${SB}`, "bun add -g sproutboat@latest"],
    ["pnpm global", `/Users/a/Library/pnpm/global/5/${SB}`, "pnpm add -g sproutboat@latest"],
    ["yarn global", `/Users/a/.config/yarn/global/${SB}`, "yarn global add sproutboat@latest"],
    ["project dependency", `/work/app/${SB}`, "bump the sproutboat dependency"],
    [
      "project dependency under pnpm",
      `/work/app/node_modules/.pnpm/@sproutboat+cli-darwin-arm64@0.77.0/${SB}`,
      "bump the sproutboat dependency",
    ],
    ["a standalone binary", "/usr/local/bin/sproutboat", "install the latest the way you installed it"],
    ["running from source", "/Users/a/.bun/bin/bun", "install the latest the way you installed it"],
  ];
  for (const [name, executable, hint] of cases) test(name, () => expect(updateHint(executable)).toBe(hint));

  test("a project that lives under a path called lib/node_modules/other is still a project", () => {
    expect(updateHint(`/lib/node_modules/other/${SB}`)).toBe("bump the sproutboat dependency");
  });
});

describe("the update cache", () => {
  let directory: string;
  const cachePath = () => join(directory, "sproutboat", "update-check.json");

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "sb-update-check-"));
    await mkdir(join(directory, "sproutboat"));
  });
  afterAll(() => rm(directory, { recursive: true, force: true }));

  async function ask(code: string, env: Record<string, string> = {}): Promise<string> {
    const base = { ...process.env, SPROUTBOAT_CONFIG_DIR: directory, CI: "", SPROUTBOAT_NO_UPDATE_CHECK: "" };
    const child = Bun.spawn([process.execPath, "-e", `import * as u from "./src/update-check"; ${code}`], {
      env: { ...base, ...env },
      stdout: "pipe",
      stderr: "pipe",
      cwd: join(import.meta.dir, ".."),
    });
    return (await new Response(child.stdout).text()).trim();
  }
  const outdated = (current: string, env?: Record<string, string>) =>
    ask(`console.log(String(await u.outdatedVersion(${JSON.stringify(current)})))`, env);

  test("a cached newer release is reported without touching the network", async () => {
    await writeFile(cachePath(), JSON.stringify({ checkedAt: Date.now(), latest: "9.9.9" }));
    expect(await outdated("0.74.1")).toBe("9.9.9");
  });
  test("nothing is reported when already on the latest", async () => {
    expect(await outdated("9.9.9")).toBe("undefined");
  });
  test("CI and SPROUTBOAT_NO_UPDATE_CHECK stay silent", async () => {
    expect(await outdated("0.74.1", { CI: "true" })).toBe("undefined");
    expect(await outdated("0.74.1", { SPROUTBOAT_NO_UPDATE_CHECK: "1" })).toBe("undefined");
  });

  test("when the notice was shown is kept next to the version, and a cache from an older CLI still reads", async () => {
    await writeFile(cachePath(), JSON.stringify({ checkedAt: Date.now(), latest: "9.9.9" }));
    expect(await ask("console.log(String(await u.noticeShownAt()))")).toBe("undefined");
    await ask("await u.markNoticeShown(1234567890123)");
    expect(await ask("console.log(String(await u.noticeShownAt()))")).toBe("1234567890123");
    expect(await readFile(cachePath(), "utf8")).toContain('"latest":"9.9.9"');
  });

  test("with no cache there is nothing to mark and nothing breaks", async () => {
    await rm(cachePath());
    await ask("await u.markNoticeShown(1)");
    expect(await ask("console.log(String(await u.noticeShownAt()))")).toBe("undefined");
  });
});

describe("isNewer", () => {
  const newer: Array<[string, string]> = [
    ["0.79.0", "0.78.1"],
    ["0.10.0", "0.9.0"],
    ["0.79.0", "0.79.0-rc.1"],
    ["0.79.0", "0.79.0-rc.12"],
    ["0.79.0-rc.2", "0.79.0-rc.1"],
    ["0.79.0-rc.10", "0.79.0-rc.9"],
    ["0.79.1-rc.1", "0.79.0"],
    ["0.80.0-rc.1", "0.79.0"],
  ];
  for (const [latest, current] of newer)
    test(`${latest} is newer than ${current}`, () => expect(isNewer(latest, current)).toBe(true));

  const notNewer: Array<[string, string]> = [
    ["0.79.0", "0.79.0"],
    ["0.78.1", "0.79.0"],
    ["0.78.1", "0.79.0-rc.1"],
    ["0.79.0-rc.1", "0.79.0"],
    ["0.79.0-rc.1", "0.79.0-rc.1"],
    ["0.79.0-rc.1", "0.79.0-rc.2"],
  ];
  for (const [latest, current] of notNewer)
    test(`${latest} is not newer than ${current}`, () => expect(isNewer(latest, current)).toBe(false));

  test("releaseOf drops the candidate suffix", () => {
    expect(releaseOf("0.79.0-rc.2")).toBe("0.79.0");
    expect(releaseOf("0.79.0")).toBe("0.79.0");
  });
});
