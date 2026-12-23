// The two shapes a release version can have, and what each one means. Everything that decides a channel (the npm dist-tag, the GitHub
// release flags, the plan) reads it from here, so a tag that is neither shape is an error and never defaults to a final release.
export type ReleaseVersion = {
  version: string;
  /** The version with any `-rc.K` removed: the final release this one is, or is a candidate for. */
  base: string;
  /** The candidate number, or undefined for a final release. */
  rc: number | undefined;
  kind: "rc" | "final";
  /** An rc goes to `next`, a final to `latest`. */
  distTag: "next" | "latest";
};

/** `X.Y.Z` or `X.Y.Z-rc.K`: no leading zeros, K a positive integer, lower-case `-rc.` only, no build metadata. */
const RELEASE_VERSION = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-rc\.([1-9]\d*))?$/;

export function parseReleaseVersion(version: string): ReleaseVersion {
  const match = RELEASE_VERSION.exec(version);
  if (!match)
    throw new Error(
      `"${version}" is not a release version: use X.Y.Z for a release or X.Y.Z-rc.K for a candidate (K from 1, no other suffix)`,
    );
  const base = match[1] ?? version;
  const rc = match[2] === undefined ? undefined : Number(match[2]);
  return rc === undefined
    ? { version, base, rc, kind: "final", distTag: "latest" }
    : { version, base, rc, kind: "rc", distTag: "next" };
}

/** A tag is `v` plus a release version. */
export function parseReleaseTag(tag: string): ReleaseVersion {
  if (!tag.startsWith("v")) throw new Error(`"${tag}" is not a release tag: it starts with v`);
  return parseReleaseVersion(tag.slice(1));
}
