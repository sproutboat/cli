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
  expect(await publishOnce({ dir, kind: "final", run: npm.run })).toBe("published");
  expect(npm.commands).toEqual([
    "npm view @x/pkg@1.2.3 version",
    "npm publish --provenance --ignore-scripts --tag latest",
  ]);
});

test("skips a version that is already on npm", async () => {
  const npm = fakeNpm(true);
  expect(await publishOnce({ dir, kind: "final", run: npm.run })).toBe("already-published");
  expect(npm.commands).toEqual(["npm view @x/pkg@1.2.3 version"]);
});

test("a dry run lists the package and never publishes", async () => {
  const npm = fakeNpm(false);
  expect(await publishOnce({ dir, kind: "final", dryRun: true, run: npm.run })).toBe("dry-run");
  expect(npm.commands).toEqual(["npm view @x/pkg@1.2.3 version", "npm pack --dry-run"]);
});

test("the registry lagging behind a publish is a skip, any other failure is an error", async () => {
  const lagging = fakeNpm(false, {
    code: 1,
    output: "npm error You cannot publish over the previously published versions: 1.2.3.",
  });
  expect(await publishOnce({ dir, kind: "final", run: lagging.run })).toBe("already-published");
  const broken = fakeNpm(false, { code: 1, output: "npm error code E401" });
  await expect(publishOnce({ dir, kind: "final", run: broken.run })).rejects.toThrow("npm publish failed");
});

test("--check-same fails when the published files differ", async () => {
  const same: Run = async (command) =>
    command[0] === "bun" ? { code: 0, output: "" } : { code: 0, output: "1.2.3\n" };
  expect(await publishOnce({ dir, kind: "final", checkSame: true, run: same, checkSamePath: "check.ts" })).toBe(
    "same-as-published",
  );
  const differ: Run = async (command) =>
    command[0] === "bun" ? { code: 1, output: "differs" } : { code: 0, output: "1.2.3\n" };
  await expect(
    publishOnce({ dir, kind: "final", checkSame: true, run: differ, checkSamePath: "check.ts" }),
  ).rejects.toThrow("different files");
});

async function packageDir(version: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "sb-publish-once-rc-"));
  await writeFile(join(d, "package.json"), JSON.stringify({ name: "@x/pkg", version }));
  return d;
}

/** A fake npm where `onNpm` lists the versions the registry already has. */
function registry(onNpm: string[] = []) {
  const commands: string[] = [];
  const run: Run = async (command) => {
    commands.push(command.join(" "));
    if (command[1] === "view") {
      const version = command[2]?.split("@").pop() ?? "";
      return onNpm.includes(version)
        ? { code: 0, output: version + "\n", stdout: version + "\n" }
        : { code: 1, output: "E404" };
    }
    return { code: 0, output: "" };
  };
  return { run, commands };
}

test("an rc version is published under next and never under latest", async () => {
  for (const version of ["0.79.0-rc.1", "1.0.0-rc.12", "0.1.9-rc.3"]) {
    const d = await packageDir(version);
    const npm = registry();
    expect(await publishOnce({ dir: d, kind: "rc", run: npm.run })).toBe("published");
    const publish = npm.commands.filter((c) => c.startsWith("npm publish"));
    expect(publish).toEqual(["npm publish --provenance --ignore-scripts --tag next"]);
    await rm(d, { recursive: true, force: true });
  }
});

test("a dry run of an rc says it would publish under next", async () => {
  const d = await packageDir("0.79.0-rc.2");
  const npm = registry();
  const log: string[] = [];
  const original = console.log;
  console.log = (line: string) => log.push(line);
  try {
    expect(await publishOnce({ dir: d, kind: "rc", dryRun: true, run: npm.run })).toBe("dry-run");
  } finally {
    console.log = original;
  }
  expect(log.join("\n")).toContain("--tag next");
  expect(npm.commands.some((c) => c.startsWith("npm publish"))).toBe(false);
  await rm(d, { recursive: true, force: true });
});

test("a version that is neither X.Y.Z nor X.Y.Z-rc.K is never published, whatever the kind", async () => {
  for (const version of ["0.79.0-beta.1", "0.79.0-rc.0", "0.79.0-rc.1+b", "0.79"]) {
    for (const kind of ["rc", "final"] as const) {
      const d = await packageDir(version);
      const npm = registry();
      await expect(publishOnce({ dir: d, kind, run: npm.run }), version).rejects.toThrow("not a release version");
      expect(npm.commands.filter((c) => c.startsWith("npm publish"))).toEqual([]);
      await rm(d, { recursive: true, force: true });
    }
  }
});

test("a final release refuses a candidate version", async () => {
  const d = await packageDir("0.79.0-rc.1");
  const npm = registry();
  await expect(publishOnce({ dir: d, kind: "final", run: npm.run })).rejects.toThrow("candidate version in a final");
  expect(npm.commands.filter((c) => c.startsWith("npm publish"))).toEqual([]);
  await rm(d, { recursive: true, force: true });
});

test("a candidate release refuses a plain version that is not on npm yet, and skips one that is", async () => {
  const d = await packageDir("0.1.9");
  const fresh = registry();
  await expect(publishOnce({ dir: d, kind: "rc", run: fresh.run })).rejects.toThrow("only -rc.K versions");
  expect(fresh.commands.filter((c) => c.startsWith("npm publish"))).toEqual([]);
  const there = registry(["0.1.9"]);
  expect(await publishOnce({ dir: d, kind: "rc", run: there.run })).toBe("already-published");
  expect(there.commands.filter((c) => c.startsWith("npm publish"))).toEqual([]);
  await rm(d, { recursive: true, force: true });
});
