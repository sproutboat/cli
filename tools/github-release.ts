// Release step: `bun tools/github-release.ts [--dry-run] --tag vX.Y.Z[-rc.K] --notes FILE --asset FILE...` creates the GitHub release, or
// edits it when the tag already has one (a re-run). The only place that builds a `gh release` command line. A candidate is a pre-release and
// never Latest; a final release is Latest. Anything that is not one of those two tag shapes is refused. --dry-run prints the commands only.
import { parseReleaseTag } from "./release-version";

export type Run = (command: string[]) => Promise<number>;

/** The `gh release` flags for a tag: the channel in one place. */
export function channelFlags(tag: string): string[] {
  return parseReleaseTag(tag).kind === "rc" ? ["--prerelease", "--latest=false"] : ["--latest"];
}

export function releaseCommands(options: {
  tag: string;
  notes: string;
  assets: string[];
  exists: boolean;
}): string[][] {
  const { tag, notes, assets, exists } = options;
  const flags = channelFlags(tag);
  const write = exists
    ? ["gh", "release", "edit", tag, "--title", tag, "--notes-file", notes, ...flags]
    : ["gh", "release", "create", tag, "--verify-tag", "--title", tag, "--notes-file", notes, ...flags];
  return [write, ...assets.map((asset) => ["gh", "release", "upload", tag, asset, "--clobber"])];
}

const defaultRun: Run = async (command) => {
  const child = Bun.spawn(command, { stdout: "inherit", stderr: "inherit" });
  return child.exited;
};

export async function publishRelease(options: {
  tag: string;
  notes: string;
  assets: string[];
  dryRun?: boolean;
  run?: Run;
}): Promise<string[][]> {
  const run = options.run ?? defaultRun;
  if (options.dryRun) {
    const commands = releaseCommands({ ...options, exists: false });
    for (const command of commands) console.log(`dry run, would run: ${command.join(" ")}`);
    return commands;
  }
  const commands = releaseCommands({ ...options, exists: (await run(["gh", "release", "view", options.tag])) === 0 });
  for (const command of commands) {
    console.log(command.join(" "));
    if ((await run(command)) !== 0) throw new Error(`${command.slice(0, 3).join(" ")} failed`);
  }
  return commands;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  const tag = value("--tag");
  const notes = value("--notes");
  const assets = args.filter((_, i) => args[i - 1] === "--asset");
  if (!tag || !notes) {
    console.error("usage: bun tools/github-release.ts [--dry-run] --tag vX.Y.Z[-rc.K] --notes FILE --asset FILE...");
    process.exit(2);
  }
  try {
    await publishRelease({ tag, notes, assets, dryRun: args.includes("--dry-run") });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
