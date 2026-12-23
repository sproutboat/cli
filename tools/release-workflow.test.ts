import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { channelFlags, releaseCommands } from "./github-release";
import { publishCommand } from "./npm-publish-once";
import { parseReleaseTag, parseReleaseVersion } from "./release-version";

// A candidate must never reach `latest` on npm or be the Latest GitHub release. The tools decide that from the version; these tests hold the
// tools to it and hold release.yml to the tools, so a later step that publishes or releases by hand fails here.
const workflow = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "release.yml"), "utf8");
const steps = workflow
  .split("\n")
  .filter((line) => !line.trim().startsWith("#"))
  .join("\n");

const candidates = ["0.79.0-rc.1", "0.79.0-rc.2", "0.80.0-rc.10", "1.0.0-rc.1", "12.34.56-rc.789"];
const finals = ["0.79.0", "0.80.0", "1.0.0", "12.34.56"];

test("every candidate version publishes under next and is a pre-release that is not Latest", () => {
  for (const version of candidates) {
    expect(parseReleaseVersion(version).distTag, version).toBe("next");
    const publish = publishCommand(version);
    expect(publish[publish.indexOf("--tag") + 1], version).toBe("next");
    expect(publish.join(" "), version).not.toContain("latest");
    for (const exists of [false, true]) {
      const [release] = releaseCommands({ tag: `v${version}`, notes: "n", assets: [], exists });
      expect(release, version).toContain("--prerelease");
      expect(release, version).toContain("--latest=false");
      expect(release?.includes("--latest"), version).toBe(false);
    }
  }
});

test("every final version publishes under latest and is the Latest release", () => {
  for (const version of finals) {
    const publish = publishCommand(version);
    expect(publish[publish.indexOf("--tag") + 1], version).toBe("latest");
    expect(channelFlags(`v${version}`), version).toEqual(["--latest"]);
  }
});

test("no version of any other shape gets a dist-tag or a release", () => {
  const others = [
    "0.79.0-beta.1",
    "0.79.0-rc",
    "0.79.0-rc.0",
    "0.79.0-rc.01",
    "0.79.0-RC.1",
    "0.79.0+build",
    "0.79",
    "next",
    "latest",
  ];
  for (const version of others) {
    expect(() => parseReleaseVersion(version), version).toThrow();
    expect(() => publishCommand(version), version).toThrow();
    expect(() => channelFlags(`v${version}`), version).toThrow();
    expect(() => parseReleaseTag(`v${version}`), version).toThrow();
  }
});

test("release.yml publishes only through npm-publish-once.ts and releases only through github-release.ts", () => {
  expect(steps).not.toMatch(/npm\s+publish/);
  expect(steps).not.toMatch(/npm\s+dist-tag/);
  expect(steps).not.toMatch(/gh\s+release/);
  expect(steps).not.toContain("--latest");
  expect(steps).not.toContain("--tag latest");
});

test("every publish in release.yml says what kind of release it is, and the release step runs the release tool", () => {
  const publishes = steps.split("\n").filter((line) => line.includes("npm-publish-once.ts"));
  expect(publishes).toHaveLength(3);
  for (const line of publishes) expect(line).toContain('--kind "$KIND"');
  expect(steps).toContain("KIND: ${{ needs.plan.outputs.kind }}");
  expect(steps.split("\n").filter((line) => line.includes("tools/github-release.ts"))).toHaveLength(1);
  expect(steps).toContain('--tag "$RELEASE_TAG"');
});

test("a candidate is checked against latest on npm for all six packages, and the plan alone decides the kind", () => {
  const waits = steps.split("\n").filter((line) => line.includes("tools/wait-for-npm.ts"));
  expect(waits).toHaveLength(2);
  for (const line of waits) expect(line).toContain("${NOT_LATEST:+--not-latest}");
  expect(steps).toContain("NOT_LATEST: ${{ needs.plan.outputs.kind == 'rc' && 'true' || '' }}");
  expect(steps).toContain("run: bun .release-tooling/tools/release-plan.ts");
});

test("a run on another ref than the tag is a dry run and cannot publish", () => {
  expect(steps).toContain("REF_OVERRIDE: ${{ inputs.ref }}");
  expect(steps).toContain("CODE_REF: ${{ inputs.ref || inputs.tag || github.ref }}");
  expect(readFileSync(join(import.meta.dir, "release-plan.ts"), "utf8")).toContain("publish must be off");
});
