import { expect, test } from "bun:test";
import { channelFlags, publishRelease, releaseCommands } from "./github-release";

const RCS = ["v0.79.0-rc.1", "v0.79.0-rc.9", "v1.0.0-rc.1", "v0.80.3-rc.14"];
const FINALS = ["v0.79.0", "v0.78.1", "v1.0.0"];

test("a candidate is a pre-release and never Latest, whether the release is created or edited", () => {
  for (const tag of RCS)
    for (const exists of [false, true]) {
      const [write] = releaseCommands({ tag, notes: "n.md", assets: ["SHA256SUMS"], exists });
      expect(write, tag).toContain("--prerelease");
      expect(write, tag).toContain("--latest=false");
      expect(write, tag).not.toContain("--latest");
      expect(write?.slice(0, 3), tag).toEqual(["gh", "release", exists ? "edit" : "create"]);
    }
});

test("a final release is Latest, as before", () => {
  for (const tag of FINALS) {
    expect(channelFlags(tag)).toEqual(["--latest"]);
    const [create] = releaseCommands({ tag, notes: "n.md", assets: [], exists: false });
    expect(create).toEqual([
      "gh",
      "release",
      "create",
      tag,
      "--verify-tag",
      "--title",
      tag,
      "--notes-file",
      "n.md",
      "--latest",
    ]);
  }
});

test("a tag that is neither shape makes no release at all", async () => {
  for (const tag of ["v0.79.0-beta.1", "v0.79.0-rc.0", "0.79.0", "v0.79.0-rc.1+x"]) {
    expect(() => channelFlags(tag), tag).toThrow();
    const commands: string[][] = [];
    await expect(
      publishRelease({
        tag,
        notes: "n.md",
        assets: [],
        run: async (command) => {
          commands.push(command);
          return 0;
        },
      }),
    ).rejects.toThrow();
    expect(commands.filter((c) => c[2] === "create" || c[2] === "edit")).toEqual([]);
  }
});

test("assets are uploaded after the release is written, and a dry run runs nothing", async () => {
  const commands: string[][] = [];
  const run = async (command: string[]) => {
    commands.push(command);
    return command[2] === "view" ? 1 : 0;
  };
  await publishRelease({ tag: "v0.79.0-rc.1", notes: "n.md", assets: ["SHA256SUMS"], run });
  expect(commands.map((c) => c.slice(0, 3).join(" "))).toEqual([
    "gh release view",
    "gh release create",
    "gh release upload",
  ]);
  commands.length = 0;
  await publishRelease({ tag: "v0.79.0-rc.1", notes: "n.md", assets: ["SHA256SUMS"], dryRun: true, run });
  expect(commands).toEqual([]);
});
