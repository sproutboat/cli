import { expect, test } from "bun:test";
import { parseReleaseTag, parseReleaseVersion } from "./release-version";

test("a plain version is a final release on latest", () => {
  expect(parseReleaseVersion("0.79.0")).toEqual({
    version: "0.79.0",
    base: "0.79.0",
    rc: undefined,
    kind: "final",
    distTag: "latest",
  });
});

test("an rc is a candidate on next, for its base version", () => {
  expect(parseReleaseVersion("0.79.0-rc.12")).toEqual({
    version: "0.79.0-rc.12",
    base: "0.79.0",
    rc: 12,
    kind: "rc",
    distTag: "next",
  });
  expect(parseReleaseTag("v1.0.0-rc.1").distTag).toBe("next");
});

test("every other shape is refused, so nothing unknown can fall through to latest", () => {
  const refused = [
    "",
    "0.79",
    "0.79.0.1",
    "00.79.0",
    "0.079.0",
    "0.79.0-rc",
    "0.79.0-rc.",
    "0.79.0-rc.0",
    "0.79.0-rc.01",
    "0.79.0-rc.1.2",
    "0.79.0-RC.1",
    "0.79.0-beta.1",
    "0.79.0-alpha",
    "0.79.0-next.3",
    "0.79.0-rc.1+build5",
    "0.79.0+build5",
    "0.79.0-rc.-1",
    " 0.79.0",
    "0.79.0 ",
    "v0.79.0",
    "0.79.0\n",
    "latest",
  ];
  for (const version of refused) expect(() => parseReleaseVersion(version), JSON.stringify(version)).toThrow();
});

test("a tag needs the v and nothing else", () => {
  expect(parseReleaseTag("v0.79.0").version).toBe("0.79.0");
  for (const tag of ["0.79.0", "V0.79.0", "vv0.79.0", "v0.79.0-beta.1", "refs/tags/v0.79.0"])
    expect(() => parseReleaseTag(tag), tag).toThrow();
});
