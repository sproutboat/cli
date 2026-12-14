// Release step: `bun tools/npm-publish-once.ts [--dry-run] [--check-same] <package-dir>` publishes with provenance unless that exact version
// is on npm (so a re-run only does what is left); --check-same also requires the files to match (@sproutboat/dev), --dry-run only packs.
// `npm view` lags a publish by minutes: "cannot publish over the previously published versions" counts as already published.
import { dirname, join, resolve } from "node:path";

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

export async function publishOnce(options: {
  dir: string;
  dryRun?: boolean;
  checkSame?: boolean;
  run?: Run;
  checkSamePath?: string;
}): Promise<Outcome> {
  const run = options.run ?? defaultRun;
  const dir = resolve(options.dir);
  const manifest: { name: string; version: string } = await Bun.file(join(dir, "package.json")).json();
  const spec = `${manifest.name}@${manifest.version}`;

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
  if (options.dryRun) {
    console.log(`${spec} is not on npm; dry run, so only the package contents are listed`);
    const pack = await run(["npm", "pack", "--dry-run"], dir);
    if (pack.code !== 0) throw new Error(`npm pack --dry-run failed for ${spec}`);
    return "dry-run";
  }
  const publish = await run(["npm", "publish", "--provenance", "--ignore-scripts"], dir);
  if (publish.code === 0) return "published";
  if (/cannot publish over|previously published/i.test(publish.output)) {
    console.log(`${spec} was published already (npm view had not caught up): skipped`);
    return "already-published";
  }
  throw new Error(`npm publish failed for ${spec} (exit ${publish.code})`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith("--"));
  if (!dir) {
    console.error("usage: bun tools/npm-publish-once.ts [--dry-run] [--check-same] <package-dir>");
    process.exit(2);
  }
  try {
    const outcome = await publishOnce({
      dir,
      dryRun: args.includes("--dry-run"),
      checkSame: args.includes("--check-same"),
    });
    console.log(`result: ${outcome}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
