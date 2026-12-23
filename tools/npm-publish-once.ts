// Release step: `bun tools/npm-publish-once.ts --kind rc|final [--dry-run] [--check-same] <package-dir>` publishes with provenance unless that
// exact version is on npm; --check-same also requires the files to match (@sproutboat/dev), --dry-run only packs. `npm view` lags a publish
// by minutes: "cannot publish over the previously published versions" counts as already published.

// The dist-tag comes from the package's own version (rc: `next`, final: `latest`) and is always passed. --kind is what the release is: a
// candidate publishes -rc.K versions only (a plain one already on npm is skipped), a final release plain ones only.
import { dirname, join, resolve } from "node:path";
import { type ReleaseVersion, parseReleaseVersion } from "./release-version";

export type Run = (command: string[], cwd: string) => Promise<{ code: number; output: string; stdout?: string }>;

export type Outcome = "published" | "already-published" | "dry-run" | "same-as-published";

export const defaultRun: Run = async (command, cwd) => {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const output = stdout + stderr;
  process.stdout.write(output);
  return { code, output, stdout };
};

/** The one place that builds an `npm publish` command line. */
export function publishCommand(version: string): string[] {
  return ["npm", "publish", "--provenance", "--ignore-scripts", "--tag", parseReleaseVersion(version).distTag];
}

export async function publishOnce(options: {
  dir: string;
  kind: ReleaseVersion["kind"];
  dryRun?: boolean;
  checkSame?: boolean;
  run?: Run;
  checkSamePath?: string;
}): Promise<Outcome> {
  const run = options.run ?? defaultRun;
  const dir = resolve(options.dir);
  const manifest: { name: string; version: string } = await Bun.file(join(dir, "package.json")).json();
  const spec = `${manifest.name}@${manifest.version}`;
  const release = parseReleaseVersion(manifest.version);
  if (release.kind === "rc" && options.kind === "final")
    throw new Error(`${spec} is a candidate version in a final release`);

  const view = await run(["npm", "view", spec, "version"], dir);
  if (view.code === 0 && (view.stdout ?? view.output).trim() === manifest.version) {
    if (!options.checkSame) {
      console.log(`${spec} is already on npm: skipped`);
      return "already-published";
    }
    console.log(`${spec} is already on npm: checking it is the same code`);
    const same = await run(
      ["bun", options.checkSamePath ?? join(dirname(import.meta.path), "check-published-package.ts"), dir],
      dir,
    );
    if (same.code !== 0) throw new Error(`${spec} is on npm with different files; bump the version`);
    return "same-as-published";
  }
  if (release.kind === "final" && options.kind === "rc")
    throw new Error(
      `${spec} is not on npm and is not a candidate version: a candidate release publishes only -rc.K versions, so that the final can still change them`,
    );
  const command = publishCommand(manifest.version);
  if (options.dryRun) {
    console.log(
      `${spec} is not on npm; dry run, so only the package contents are listed. A real run: ${command.join(" ")}`,
    );
    const pack = await run(["npm", "pack", "--dry-run"], dir);
    if (pack.code !== 0) throw new Error(`npm pack --dry-run failed for ${spec}`);
    return "dry-run";
  }
  const publish = await run(command, dir);
  if (publish.code === 0) return "published";
  if (/cannot publish over|previously published/i.test(publish.output)) {
    console.log(`${spec} was published already (npm view had not caught up): skipped`);
    return "already-published";
  }
  throw new Error(`npm publish failed for ${spec} (exit ${publish.code})`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const kindAt = args.indexOf("--kind");
  const kind = kindAt < 0 ? undefined : args[kindAt + 1];
  const dir = args.find((a, i) => !a.startsWith("--") && i !== kindAt + 1);
  if (!dir || (kind !== "rc" && kind !== "final")) {
    console.error("usage: bun tools/npm-publish-once.ts --kind rc|final [--dry-run] [--check-same] <package-dir>");
    process.exit(2);
  }
  try {
    const outcome = await publishOnce({
      dir,
      kind,
      dryRun: args.includes("--dry-run"),
      checkSame: args.includes("--check-same"),
    });
    console.log(`result: ${outcome}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
