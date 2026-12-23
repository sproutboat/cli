// Release step, the first job: `bun tools/release-plan.ts` in the checkout of the code to release. Reads RELEASE_TAG, PUBLISH, REF_OVERRIDE and
// GITHUB_OUTPUT, checks the release is consistent before anything is built, writes release-notes.md and the outputs. Any failure stops the run.
// A tag is `vX.Y.Z` (final) or `vX.Y.Z-rc.K` (candidate); anything else fails here, so nothing defaults to a final release.
import { appendFileSync } from "node:fs";
import { type ReleaseVersion, parseReleaseTag, parseReleaseVersion } from "./release-version";

export type Plan = ReleaseVersion & { devVersion: string; notes: string };

export type Manifest = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

export type PlanInput = {
  tag: string;
  publish: boolean;
  refOverride?: string;
  /** Parsed JSON of a file in the checkout, by path. */
  manifest: (path: string) => Manifest;
  changelog: string;
  /** Whether npm has this exact `name@version`. Only asked in a candidate release, for a plain `@sproutboat/dev` version. */
  onNpm: (spec: string) => Promise<boolean>;
};

const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

export const FINAL_FOOTER =
  "Install: `npm i -g sproutboat`. Server setup and deploy: [docs/deploy-host.md](https://github.com/sproutboat/cli/blob/main/docs/deploy-host.md).\n\n`SHA256SUMS` lists the SHA-256 of each platform executable (`<os>-<arch>/bin/sproutboat`, as in the `@sproutboat/cli-<os>-<arch>` package).";

export function rcFooter(release: ReleaseVersion): string {
  return `**Release candidate ${release.rc} of ${release.base}, for testing.** It is a pre-release and not the latest release: \`npm i -g sproutboat\` does not install it. Install it by its version: \`npm i -g sproutboat@${release.version}\`. Server setup and deploy: [docs/deploy-host.md](https://github.com/sproutboat/cli/blob/main/docs/deploy-host.md).\n\n\`SHA256SUMS\` lists the SHA-256 of each platform executable (\`<os>-<arch>/bin/sproutboat\`, as in the \`@sproutboat/cli-<os>-<arch>\` package).`;
}

/** The notes of a release: its CHANGELOG section. A candidate reads `## [X.Y.Z-rc.K]` if there is one, else the section of the release it is for. */
export function changelogSection(changelog: string, release: ReleaseVersion): string {
  const lines = changelog.split("\n");
  const headings = release.kind === "rc" ? [release.version, release.base] : [release.version];
  let start = -1;
  for (const heading of headings) {
    start = lines.findIndex((l) => l.startsWith(`## [${heading}]`));
    if (start >= 0) break;
  }
  if (start < 0) throw new Error(`CHANGELOG.md has no ${headings.map((h) => `"## [${h}]"`).join(" or ")} section`);
  let end = lines.findIndex((l, i) => i > start && l.startsWith("## ["));
  if (end < 0) end = lines.length;
  // Drop the link-reference lines at the end of the file ("[0.75.0]: https://...") if they fall inside.
  const body = lines
    .slice(start + 1, end)
    .filter((l) => !/^\[[^\]]+\]: https?:\/\//.test(l))
    .join("\n")
    .trim();
  if (!body) throw new Error(`the CHANGELOG section for ${release.version} is empty`);
  return body;
}

/**
 * Every version in the tree is the tag's. `@sproutboat/dev` is plain in a final release; in a candidate it is -rc.K, or plain and on npm
 * already, because a plain version a candidate published could not be changed by the final.
 */
export async function planRelease(input: PlanInput): Promise<Plan> {
  const release = parseReleaseTag(input.tag);
  const { version } = release;
  if (input.refOverride && input.publish)
    throw new Error("a run on another ref than the tag is a dry run: publish must be off");

  const root = input.manifest("package.json");
  if (root.version !== version) throw new Error(`tag ${version} != package.json ${root.version}`);
  for (const dir of PLATFORMS) {
    const pkg = input.manifest(`platform-packages/${dir}/package.json`);
    if (pkg.version !== version) throw new Error(`tag ${version} != platform-packages/${dir} ${pkg.version}`);
    const pin = root.optionalDependencies?.[pkg.name ?? ""];
    if (pin !== version) throw new Error(`package.json pins ${pkg.name} to ${pin}, not ${version}`);
  }

  const dev = input.manifest("packages/dev/package.json");
  const devVersion = dev.version ?? "";
  const devPin = root.dependencies?.["@sproutboat/dev"];
  if (devPin !== devVersion)
    throw new Error(`package.json pins @sproutboat/dev to ${devPin}, packages/dev is ${devVersion}`);
  const devRelease = parseReleaseVersion(devVersion);
  if (release.kind === "final" && devRelease.kind === "rc")
    throw new Error(`@sproutboat/dev is ${devVersion} in a final release: set it to ${devRelease.base}`);
  if (release.kind === "rc" && devRelease.kind === "final" && !(await input.onNpm(`@sproutboat/dev@${devVersion}`)))
    throw new Error(
      `@sproutboat/dev ${devVersion} is not on npm, and a candidate must not publish it: the final could not change it. Set it to ${devVersion}-rc.1 (and the pin in package.json)`,
    );

  const body = changelogSection(input.changelog, release);
  return { ...release, devVersion, notes: `${body}\n\n${release.kind === "rc" ? rcFooter(release) : FINAL_FOOTER}\n` };
}

const MANIFEST_FILES = /^(package\.json|packages\/dev\/package\.json|platform-packages\/[a-z0-9-]+\/package\.json)$/;
const FREE_FILES = new Set(["bun.lock", "SURFACE.md", "CHANGELOG.md"]);

/** A manifest without the version fields a release changes. */
function withoutVersions(source: string | undefined): string {
  if (source === undefined) return "";
  // SAFETY: a package.json of this repo, an object.
  const json = JSON.parse(source) as Manifest;
  json.version = undefined;
  for (const field of ["dependencies", "optionalDependencies"] as const) {
    const deps = json[field];
    if (!deps) continue;
    for (const name of Object.keys(deps))
      if (name === "@sproutboat/dev" || name.startsWith("@sproutboat/cli-")) delete deps[name];
  }
  return JSON.stringify(json);
}

/**
 * The final release is the candidate's code with its versions turned plain: what differs between the two commits, besides the lockfile,
 * SURFACE.md and the CHANGELOG, is a version in a manifest. Returns what is not.
 */
export function notVersionOnly(
  changed: Array<{ path: string; before: string | undefined; after: string | undefined }>,
): string[] {
  const problems: string[] = [];
  for (const { path, before, after } of changed) {
    if (FREE_FILES.has(path)) continue;
    if (!MANIFEST_FILES.test(path)) problems.push(path);
    else if (withoutVersions(before) !== withoutVersions(after)) problems.push(`${path} (more than its versions)`);
  }
  return problems;
}

async function git(...args: string[]): Promise<string | undefined> {
  const child = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 ? out : undefined;
}

/** For a final release whose candidates exist: the files that differ from the last candidate, other than by version. */
async function finalFromCandidate(release: ReleaseVersion): Promise<{ from: string; problems: string[] } | undefined> {
  const tags = ((await git("tag", "--list", `v${release.base}-rc.*`)) ?? "").split("\n").filter(Boolean);
  const last = tags.map((tag) => ({ tag, rc: parseReleaseTag(tag).rc ?? 0 })).sort((a, b) => b.rc - a.rc)[0];
  if (!last) return undefined;
  const names = ((await git("diff", "--name-only", `${last.tag}..HEAD`)) ?? "").split("\n").filter(Boolean);
  const changed = await Promise.all(
    names.map(async (path) => ({
      path,
      before: await git("show", `${last.tag}:${path}`),
      after: await git("show", `HEAD:${path}`),
    })),
  );
  return { from: last.tag, problems: notVersionOnly(changed) };
}

async function registryHas(spec: string): Promise<boolean> {
  const at = spec.lastIndexOf("@");
  const response = await fetch(`https://registry.npmjs.org/${spec.slice(0, at)}/${spec.slice(at + 1)}`, {
    headers: { accept: "application/json" },
  });
  if (response.status === 200) return true;
  if (response.status === 404) return false;
  throw new Error(`npm answered ${response.status} for ${spec}`);
}

if (import.meta.main) {
  try {
    const { readFileSync, writeFileSync } = await import("node:fs");
    const tag = process.env.RELEASE_TAG ?? "";
    const publish = process.env.PUBLISH === "true";
    const plan = await planRelease({
      tag,
      publish,
      refOverride: process.env.REF_OVERRIDE,
      // SAFETY: the manifests of this repo.
      manifest: (path) => JSON.parse(readFileSync(path, "utf8")) as Manifest,
      changelog: readFileSync("CHANGELOG.md", "utf8"),
      onNpm: registryHas,
    });
    if (plan.kind === "final") {
      const found = await finalFromCandidate(plan);
      if (found && found.problems.length > 0)
        throw new Error(
          `${tag} is not ${found.from} with its versions made plain; these differ: ${found.problems.join(", ")}. Fix on main, then cut a new candidate.`,
        );
      console.log(
        found ? `${tag} differs from ${found.from} by versions only` : `no candidate of ${plan.base} was tagged`,
      );
    }
    writeFileSync("release-notes.md", plan.notes);
    console.log(
      `${tag}: ${plan.kind}, npm dist-tag ${plan.distTag}, @sproutboat/dev ${plan.devVersion}, publish ${publish}`,
    );
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `version=${plan.version}\nbase=${plan.base}\nkind=${plan.kind}\nnpm_tag=${plan.distTag}\ndev_version=${plan.devVersion}\npublish=${publish}\n`,
      );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
