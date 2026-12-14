import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Run, publishOnce } from "./npm-publish-once";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "sb-publish-once-test-"));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "@x/pkg", version: "1.2.3" }));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A fake npm: `view` answers per `onNpm`, `publish` per `publish`; every command is recorded. */
function fakeNpm(onNpm: boolean, publish: { code: number; output: string } = { code: 0, output: "" }) {
  const commands: string[] = [];
  const run: Run = async (command) => {
    commands.push(command.join(" "));
    if (command[1] === "view")
      return onNpm
        ? { code: 0, output: "npm warn x\n1.2.3\n", stdout: "1.2.3\n" }
        : { code: 1, output: "npm error code E404" };
    if (command[1] === "publish") return publish;
    return { code: 0, output: "" };
  };
  return { run, commands };
}

test("publishes with provenance and without scripts when the version is new", async () => {
  const npm = fakeNpm(false);
  expect(await publishOnce({ dir, run: npm.run })).toBe("published");
  expect(npm.commands).toEqual(["npm view @x/pkg@1.2.3 version", "npm publish --provenance --ignore-scripts"]);
});

test("skips a version that is already on npm", async () => {
  const npm = fakeNpm(true);
  expect(await publishOnce({ dir, run: npm.run })).toBe("already-published");
  expect(npm.commands).toEqual(["npm view @x/pkg@1.2.3 version"]);
});

test("a dry run lists the package and never publishes", async () => {
  const npm = fakeNpm(false);
  expect(await publishOnce({ dir, dryRun: true, run: npm.run })).toBe("dry-run");
  expect(npm.commands).toEqual(["npm view @x/pkg@1.2.3 version", "npm pack --dry-run"]);
});

test("the registry lagging behind a publish is a skip, any other failure is an error", async () => {
  const lagging = fakeNpm(false, {
    code: 1,
    output: "npm error You cannot publish over the previously published versions: 1.2.3.",
  });
  expect(await publishOnce({ dir, run: lagging.run })).toBe("already-published");
  const broken = fakeNpm(false, { code: 1, output: "npm error code E401" });
  await expect(publishOnce({ dir, run: broken.run })).rejects.toThrow("npm publish failed");
});

test("--check-same fails when the published files differ", async () => {
  const same: Run = async (command) =>
    command[0] === "bun" ? { code: 0, output: "" } : { code: 0, output: "1.2.3\n" };
  expect(await publishOnce({ dir, checkSame: true, run: same, checkSamePath: "check.ts" })).toBe("same-as-published");
  const differ: Run = async (command) =>
    command[0] === "bun" ? { code: 1, output: "differs" } : { code: 0, output: "1.2.3\n" };
  await expect(publishOnce({ dir, checkSame: true, run: differ, checkSamePath: "check.ts" })).rejects.toThrow(
    "different files",
  );
});
