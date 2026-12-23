import { expect, test } from "bun:test";
import { type Manifest, type PlanInput, changelogSection, notVersionOnly, planRelease } from "./release-plan";
import { parseReleaseVersion } from "./release-version";

const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

/** A consistent tree at `version`, with @sproutboat/dev at `dev`. */
function tree(version: string, dev: string, changelog?: string): Pick<PlanInput, "manifest" | "changelog"> {
  const files = new Map<string, Manifest>(
    Object.entries({
      "package.json": {
        version,
        dependencies: { "@sproutboat/dev": dev },
        optionalDependencies: Object.fromEntries(PLATFORMS.map((d) => [`@sproutboat/cli-${d}`, version])),
      },
      "packages/dev/package.json": { name: "@sproutboat/dev", version: dev },
    }),
  );
  for (const d of PLATFORMS)
    files.set(`platform-packages/${d}/package.json`, { name: `@sproutboat/cli-${d}`, version });
  const base = version.split("-")[0];
  return {
    manifest: (path) => files.get(path) ?? {},
    changelog:
      changelog ??
      `# Changelog\n\n## Unreleased\n\n## [${base}] - 2026-12-24\n\n### Fixed\n\n- A thing.\n\n## [0.1.0] - 2026-01-01\n\n- Old.\n`,
  };
}

const plan = (tag: string, version: string, dev: string, extra: Partial<PlanInput> = {}) =>
  planRelease({ tag, publish: true, onNpm: async () => true, ...tree(version, dev), ...extra });

test("a final release plans as latest, with the CHANGELOG section and the install footer", async () => {
  const result = await plan("v0.79.0", "0.79.0", "0.1.9");
  expect(result).toMatchObject({ kind: "final", distTag: "latest", base: "0.79.0", devVersion: "0.1.9" });
  expect(result.notes).toContain("A thing.");
  expect(result.notes).toContain("Install: `npm i -g sproutboat`.");
  expect(result.notes).not.toContain("Old.");
});

test("a candidate plans as next, reads the section of the release it is for, and says how to install it", async () => {
  const result = await plan("v0.79.0-rc.2", "0.79.0-rc.2", "0.1.9-rc.1");
  expect(result).toMatchObject({ kind: "rc", distTag: "next", base: "0.79.0", rc: 2 });
  expect(result.notes).toContain("A thing.");
  expect(result.notes).toContain("npm i -g sproutboat@0.79.0-rc.2");
  expect(result.notes).not.toContain("Install: `npm i -g sproutboat`.");
});

test("a candidate may have its own CHANGELOG heading, which wins over the base one", () => {
  const log = "## [0.79.0-rc.1] - 2026-12-23\n\n- rc note.\n\n## [0.79.0] - 2026-12-24\n\n- base note.\n";
  expect(changelogSection(log, parseReleaseVersion("0.79.0-rc.1"))).toBe("- rc note.");
  expect(changelogSection(log, parseReleaseVersion("0.79.0-rc.2"))).toBe("- base note.");
  expect(() => changelogSection(log, parseReleaseVersion("0.80.0"))).toThrow('no "## [0.80.0]"');
  expect(() => changelogSection("## [0.79.0] - x\n\n## [0.78.0] - y\n- z\n", parseReleaseVersion("0.79.0"))).toThrow(
    "empty",
  );
});

test("every version in the tree has to be the tag's", async () => {
  await expect(plan("v0.79.0-rc.1", "0.79.0", "0.1.9")).rejects.toThrow("tag 0.79.0-rc.1 != package.json 0.79.0");
  const mixed = tree("0.79.0-rc.1", "0.1.9-rc.1");
  const manifest: PlanInput["manifest"] = (path) =>
    path === "platform-packages/linux-x64/package.json"
      ? { name: "@sproutboat/cli-linux-x64", version: "0.79.0" }
      : mixed.manifest(path);
  await expect(plan("v0.79.0-rc.1", "x", "x", { manifest, changelog: mixed.changelog })).rejects.toThrow(
    "platform-packages/linux-x64",
  );
  const pins = tree("0.79.0-rc.1", "0.1.9-rc.1");
  const pinned: PlanInput["manifest"] = (path) => {
    const file = pins.manifest(path);
    return path === "package.json"
      ? { ...file, optionalDependencies: { ...file.optionalDependencies, "@sproutboat/cli-darwin-x64": "0.78.1" } }
      : file;
  };
  await expect(plan("v0.79.0-rc.1", "x", "x", { manifest: pinned, changelog: pins.changelog })).rejects.toThrow(
    "pins @sproutboat/cli-darwin-x64",
  );
});

test("a tag that is not a release version plans nothing, even when the tree agrees with it", async () => {
  for (const tag of ["v0.79.0-beta.1", "v0.79.0-rc.0", "v0.79.0-rc.1+x", "0.79.0"])
    await expect(plan(tag, tag.replace(/^v/, ""), "0.1.9"), tag).rejects.toThrow();
});

test("@sproutboat/dev in a final release is plain; in a candidate it is rc, or plain and already on npm", async () => {
  await expect(plan("v0.79.0", "0.79.0", "0.1.9-rc.1")).rejects.toThrow("set it to 0.1.9");
  await expect(plan("v0.79.0-rc.1", "0.79.0-rc.1", "0.1.9", { onNpm: async () => false })).rejects.toThrow(
    "final could not change it",
  );
  const asked: string[] = [];
  await plan("v0.79.0-rc.1", "0.79.0-rc.1", "0.1.8", {
    onNpm: async (spec) => {
      asked.push(spec);
      return true;
    },
  });
  expect(asked).toEqual(["@sproutboat/dev@0.1.8"]);
  await expect(plan("v0.79.0", "0.79.0", "0.1.9", { onNpm: async () => false })).resolves.toBeDefined();
  const mismatch = tree("0.79.0-rc.1", "0.1.9-rc.1");
  const manifest: PlanInput["manifest"] = (path) =>
    path === "packages/dev/package.json" ? { name: "@sproutboat/dev", version: "0.1.9-rc.2" } : mismatch.manifest(path);
  await expect(plan("v0.79.0-rc.1", "x", "x", { manifest, changelog: mismatch.changelog })).rejects.toThrow(
    "pins @sproutboat/dev",
  );
});

test("a dry run on another ref cannot publish", async () => {
  await expect(plan("v0.79.0-rc.1", "0.79.0-rc.1", "0.1.9-rc.1", { refOverride: "some-branch" })).rejects.toThrow(
    "publish must be off",
  );
  await expect(
    plan("v0.79.0-rc.1", "0.79.0-rc.1", "0.1.9-rc.1", { refOverride: "some-branch", publish: false }),
  ).resolves.toBeDefined();
});

test("a final release differs from its last candidate by versions, the lockfile, SURFACE.md and the CHANGELOG only", () => {
  const manifest = (version: string, extra = {}) =>
    JSON.stringify({
      name: "sproutboat",
      version,
      dependencies: { "@sproutboat/dev": version, left: "1" },
      optionalDependencies: { "@sproutboat/cli-linux-x64": version },
      ...extra,
    });
  const clean = [
    { path: "package.json", before: manifest("0.79.0-rc.2"), after: manifest("0.79.0") },
    { path: "platform-packages/linux-x64/package.json", before: manifest("0.79.0-rc.2"), after: manifest("0.79.0") },
    { path: "bun.lock", before: "a", after: "b" },
    { path: "SURFACE.md", before: "a", after: "b" },
    { path: "CHANGELOG.md", before: "a", after: "b" },
  ];
  expect(notVersionOnly(clean)).toEqual([]);
  expect(notVersionOnly([{ path: "src/main.ts", before: "a", after: "b" }])).toEqual(["src/main.ts"]);
  expect(
    notVersionOnly([
      { path: "package.json", before: manifest("0.79.0-rc.2"), after: manifest("0.79.0", { scripts: { x: "y" } }) },
    ]),
  ).toEqual(["package.json (more than its versions)"]);
  const otherDep = JSON.stringify({
    name: "sproutboat",
    version: "0.79.0",
    dependencies: { "@sproutboat/dev": "0.79.0", left: "2" },
    optionalDependencies: { "@sproutboat/cli-linux-x64": "0.79.0" },
  });
  expect(notVersionOnly([{ path: "package.json", before: manifest("0.79.0-rc.2"), after: otherDep }])).toEqual([
    "package.json (more than its versions)",
  ]);
});
