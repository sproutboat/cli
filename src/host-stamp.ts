/**
 * What `deploy --host` records about a release in the `deploy` key of its build.json: the commit, the time, the versions that
 * built it and its kept bundle (sproutd reads the fields it knows and ignores the rest). Pure functions plus the one git question.
 */
import { HOST_BUILD_DIR } from "./host-stage";
import { jsonObject, parseJsonValue, type JsonValue } from "./json";

export type GitInfo = {
  /** The short sha (`git rev-parse --short HEAD`). */
  commit: string;
  sha: string;
  /** Uncommitted changes in the project folder. */
  dirty: boolean;
};

/** The `deploy` key of build.json: the git fields are missing when the project is not in a git repository. */
export type DeployStamp = {
  at: string;
  commit?: string;
  sha?: string;
  dirty?: boolean;
};

/** Where a release keeps what it was compiled from, relative to the release root. A dot folder, which sproutd does not serve. */
export const KEPT_DIR = ".sproutboat/bundle";

/**
 * 1: one ES module bundled by the CLI's own bundler (src/bundle.ts), Node shims included, with the wrangler file beside it
 * whose `main` names it. A later bundle that leaves the shims to sproutd gets another number.
 */
export const BUNDLE_FORMAT = 1;

/** The `bundle` entry of a release's `deploy` key: the kept folder, the files in it, and the bundle's sha256. */
export type BundleRecord = { format: number; dir: string; main: string; wrangler: string; sha256: string };

/**
 * The whole `deploy` key a release gets: the stamp, the CLI that deployed it, the sproutd version and ABI of the kit that
 * compiled it, and its bundle. `bundle` is null for an assets-only project, which has none.
 */
export type ReleaseRecord = DeployStamp & {
  cli: string;
  sproutd?: string;
  abi?: string;
  bundle: BundleRecord | null;
};

export function bundleRecord(input: { main: string; wrangler: string; sha256: string }): BundleRecord {
  return { format: BUNDLE_FORMAT, dir: KEPT_DIR, ...input };
}

/** The record with its keys in one order: the stamp first, then the versions, then the bundle. */
export function releaseRecord(
  stamp: DeployStamp,
  input: { cli: string; sproutd?: string; abi?: string; bundle: BundleRecord | null },
): ReleaseRecord {
  const versions: Pick<ReleaseRecord, "sproutd" | "abi"> = {};
  if (input.sproutd !== undefined) versions.sproutd = input.sproutd;
  if (input.abi !== undefined) versions.abi = input.abi;
  return { ...stamp, cli: input.cli, ...versions, bundle: input.bundle };
}

export function makeStamp(git: GitInfo | undefined, now: Date): DeployStamp {
  return git === undefined
    ? { at: now.toISOString() }
    : { at: now.toISOString(), commit: git.commit, sha: git.sha, dirty: git.dirty };
}

/** `b4c5d6e`, or `b4c5d6e-dirty`; undefined for a stamp with no git fields. */
export function commitText(stamp: DeployStamp): string | undefined {
  return stamp.commit === undefined ? undefined : `${stamp.commit}${stamp.dirty === true ? "-dirty" : ""}`;
}

/** `now`, `12 min ago`, `3 h ago`, `2 days ago`; a time in the future (a skewed clock) is `now`. */
export function ageText(at: Date, now: Date): string {
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** `<release> · b4c5d6e`: the value of a `copied` or `release` line. */
export function withCommit(release: string, stamp: DeployStamp | undefined): string {
  const commit = stamp === undefined ? undefined : commitText(stamp);
  return commit === undefined ? release : `${release} · ${commit}`;
}

/** `<release> · b4c5d6e · deployed 12 min ago`: the release that serves, with what its stamp says; a release without a stamp is its id. */
export function servingText(release: string, stamp: DeployStamp | undefined, now: Date): string {
  if (stamp === undefined) return release;
  const parts = [release];
  const commit = commitText(stamp);
  if (commit !== undefined) parts.push(commit);
  parts.push(`deployed ${ageText(new Date(stamp.at), now)}`);
  return parts.join(" · ");
}

/** The stamp in a build.json text, or undefined when the file has none (a release from before, or a build.json of someone else's). */
export function readStamp(text: string): DeployStamp | undefined {
  let root: JsonValue;
  try {
    root = parseJsonValue(text);
  } catch {
    return undefined;
  }
  const deploy = jsonObject(root)?.deploy;
  const fields = deploy === undefined ? undefined : jsonObject(deploy);
  const at = fields?.at;
  if (fields === undefined || at === undefined || at !== String(at) || Number.isNaN(Date.parse(at))) return undefined;
  const stamp: DeployStamp = { at };
  const commit = fields.commit;
  if (commit !== undefined && commit === String(commit)) stamp.commit = commit;
  const sha = fields.sha;
  if (sha !== undefined && sha === String(sha)) stamp.sha = sha;
  if (fields.dirty === true || fields.dirty === false) stamp.dirty = fields.dirty;
  return stamp;
}

/** build.json with the stamp under `deploy`; every other key as it was. */
export function withStamp(text: string, stamp: DeployStamp): string {
  const root = jsonObject(parseJsonValue(text));
  if (root === undefined) throw new Error("build.json is not an object");
  return `${JSON.stringify({ ...root, deploy: stamp }, null, 2)}\n`;
}

/**
 * The commit the project at `directory` is at, whether anything in that folder is uncommitted (`dist/` and the folder the
 * local build writes do not count), or undefined when it is not in a git repository or git is not there.
 */
export async function gitInfo(directory: string): Promise<GitInfo | undefined> {
  const git = async (...args: string[]): Promise<string | undefined> => {
    try {
      const run = Bun.spawn(["git", "-C", directory, ...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      });
      const [out, code] = await Promise.all([new Response(run.stdout).text(), run.exited]);
      return code === 0 ? out : undefined;
    } catch {
      return undefined;
    }
  };
  const sha = (await git("rev-parse", "HEAD"))?.trim();
  const commit = (await git("rev-parse", "--short", "HEAD"))?.trim();
  if (sha === undefined || commit === undefined || sha === "" || commit === "") return undefined;
  const changes = await git("status", "--porcelain", "--", ".", ":(exclude)dist", `:(exclude)${HOST_BUILD_DIR}`);
  return { commit, sha, dirty: changes === undefined ? false : changes.trim() !== "" };
}
