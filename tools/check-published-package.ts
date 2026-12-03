// Release guard: `bun tools/check-published-package.ts <package-dir>` fails when the version is on npm but the files
// `npm pack` would publish differ from the registry's (a forgotten bump ships stale code). Compares file names and a
// SHA-256 per file, not tarball bytes (npm and zlib versions change those). A failed download is a failure, never a pass.
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type TarballDiff = { onlyLocal: string[]; onlyPublished: string[]; changed: string[] };

async function filesOf(root: string, dir = ""): Promise<string[]> {
  const entries = await readdir(join(root, dir), { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await filesOf(root, path)));
    else out.push(path);
  }
  return out.sort();
}

async function unpack(tarball: string, into: string): Promise<Map<string, string>> {
  await mkdir(into, { recursive: true });
  const untar = Bun.spawn(["tar", "-xzf", tarball, "-C", into], { stdout: "ignore", stderr: "pipe" });
  const [code, err] = await Promise.all([untar.exited, new Response(untar.stderr).text()]);
  if (code !== 0) throw new Error(`tar could not read ${tarball}: ${err.trim()}`);
  const hashes = new Map<string, string>();
  for (const file of await filesOf(into)) {
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(await readFile(join(into, file)));
    hashes.set(file, hasher.digest("hex"));
  }
  return hashes;
}

/** What differs between two `.tgz` files, by content. Empty arrays everywhere means the same package. */
export async function compareTarballs(local: string, published: string): Promise<TarballDiff> {
  const work = await mkdtemp(join(tmpdir(), "sb-pack-compare-"));
  try {
    const [mine, theirs] = await Promise.all([
      unpack(local, join(work, "local")),
      unpack(published, join(work, "published")),
    ]);
    return {
      onlyLocal: [...mine.keys()].filter((file) => !theirs.has(file)),
      onlyPublished: [...theirs.keys()].filter((file) => !mine.has(file)),
      changed: [...mine.keys()].filter((file) => theirs.has(file) && theirs.get(file) !== mine.get(file)),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export function describeDiff(diff: TarballDiff): string {
  return [
    ...diff.changed.map((file) => `  changed: ${file}`),
    ...diff.onlyLocal.map((file) => `  not on npm yet: ${file}`),
    ...diff.onlyPublished.map((file) => `  only on npm: ${file}`),
  ].join("\n");
}

export const isSame = (diff: TarballDiff): boolean =>
  diff.changed.length === 0 && diff.onlyLocal.length === 0 && diff.onlyPublished.length === 0;

type PackEntry = { filename?: string };

/**
 * The tarball name from `npm pack --json`: npm 11 prints an array, npm 12 an object keyed by package name. `prepare` (lefthook)
 * prints to stdout before the JSON, so parsing starts at the first line that opens it.
 */
export function packedFilename(output: string): string {
  const start = output.search(/^[[{]/m);
  // SAFETY: `npm pack --json` prints one of the three shapes in PackEntry's doc comment; a different shape finds no filename below and throws.
  const parsed = JSON.parse(start < 0 ? output : output.slice(start)) as
    | PackEntry[]
    | PackEntry
    | Record<string, PackEntry>;
  const entries: (PackEntry | undefined)[] = Array.isArray(parsed) ? parsed : [parsed, ...Object.values(parsed)];
  const filename = entries.find((entry) => entry?.filename)?.filename;
  if (!filename) throw new Error(`npm pack --json gave no filename: ${output.slice(0, 200)}`);
  return filename;
}

async function run(command: string[], cwd: string): Promise<string> {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`${command.join(" ")} failed (${code}): ${err.trim() || out.trim()}`);
  return out.trim();
}

async function main(): Promise<void> {
  const dir = resolve(process.argv[2] ?? ".");
  // SAFETY: a workspace package.json in this repo, which always has a name and a version.
  const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { name: string; version: string };
  const spec = `${manifest.name}@${manifest.version}`;
  const work = await mkdtemp(join(tmpdir(), "sb-published-check-"));
  try {
    const local = join(work, packedFilename(await run(["npm", "pack", "--json", "--pack-destination", work], dir)));
    const url = await run(["npm", "view", spec, "dist.tarball"], dir);
    if (!url.startsWith("https://")) throw new Error(`npm view ${spec} gave no tarball url: ${url}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`could not download ${url}: ${response.status}`);
    const published = join(work, "published.tgz");
    await Bun.write(published, response);
    const diff = await compareTarballs(local, published);
    if (!isSame(diff)) {
      console.error(
        `${spec} is on npm, but the files in this checkout are different:\n${describeDiff(diff)}\n` +
          `Bump the version of ${manifest.name} (package.json here and the exact pin in the root package.json), or the CLI ` +
          `ships the new code while library users keep the old.`,
      );
      process.exit(1);
    }
    console.log(`${spec} is on npm and matches this checkout`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main().catch((error) => {
    console.error(`published-package check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
