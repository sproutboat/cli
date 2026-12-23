---
name: release
description: Cut a sproutboat/cli release candidate or final release. Pick the next version from what actually changed since the last tag, update CHANGELOG.md, prepare the release PR, and (only when the owner says so) tag it. Use when the user asks to release, cut an rc or a release, ship a version, tag a release, or asks what the next version number should be.
---

# Release sproutboat/cli

Tagging `vX.Y.Z` or `vX.Y.Z-rc.K` here triggers an immediate, real `npm publish`
(`.github/workflows/release.yml`, on push of a tag matching `v*`; its `plan` job accepts only those two
shapes and checks every version against the tag). There is no manual approval
step in CI. **Never tag or push a tag without the user explicitly saying to
proceed after seeing the drafted version and changelog.** Everything before
that point is safe to do and iterate on freely.

## 0. Which release is this? (owner decision 2026-12-23)

- **No CLI release straight after a fix.** Fixes collect on main. A batch gets a release candidate
  (`vX.Y.Z-rc.1`), the candidate is tested (checklist in AGENTS.md "Releasing"), what the test finds is fixed
  (`-rc.2`, ...), and then the final `vX.Y.Z` is cut from the last candidate.
- **CLI and sproutd finals go out together**, with one set of posts. Both products' candidates are tested together.
- **A patch release in between** (a plain `vX.Y.Z` with no candidate) only when people cannot install, build, deploy
  or run dev. Say which of the four it is in the PR.
- A candidate publishes under the npm dist-tag `next` and is a GitHub pre-release that is not Latest; the workflow
  decides that from the version, not from anything you set. `npm i -g sproutboat` and the update check never see it.
- While a candidate is being tested only its fixes merge to main. The final's PR must differ from the last
  candidate by versions only (`plan` fails otherwise), so an unrelated merge in between means another candidate.

Work out which one you are doing:

```bash
git tag --list 'v*-rc.*' --sort=-v:refname | head -3   # is a candidate already out for the next version?
```

No candidate for the pending version: you are preparing `-rc.1` (§1 to §5, with the candidate notes in §5).
A candidate exists and tested well: you are preparing the final (§5, "Final from a candidate").
A candidate exists and needs fixes: the fixes are ordinary PRs to main, then a "release: vX.Y.Z-rc.K+1" PR.

## 1. Orient

```bash
git status --short                          # must be clean
git branch --show-current
git fetch origin
git log --oneline -1 origin/main
```

Releases in this repo's history were always tagged on `main`, after merge.
If the current branch isn't `main` and isn't a superset of it (check with
`git merge-base --is-ancestor origin/main HEAD`), say so and ask whether to
release from the current branch anyway or wait — don't assume.

```bash
last_tag=$(git describe --tags --abbrev=0)
pkg_version=$(node -p "require('./package.json').version")
```

`package.json`'s version and the last tag are often *already* different —
this repo bumps the version in an ordinary commit mid-branch, then tags
later. If they differ, the gap between `$last_tag` and `$pkg_version` is
already-decided; your job is to check whether anything landed *since* that
bump also deserves to move the target further, not to silently re-decide it.

### `@sproutboat/dev` rides along

`packages/dev` is published by the same `release.yml`, before the CLI. If anything under it changed since the last tag
(`git diff --stat ${last_tag}..HEAD -- packages/dev`, ignoring `*.test.ts`), **bump its version** in
`packages/dev/package.json` and the exact pin in the root `package.json` (patch for a fix, minor for a feature), then
`bun install`. Without the bump the workflow fails at "publish @sproutboat/dev" (it compares the packed files with the
registry's tarball when the version already exists), and if you skipped that check the CLI would ship new engine code
while library users kept the old. Check it before tagging:

```bash
bun tools/check-published-package.ts packages/dev   # "matches this checkout", or the files that differ
```

(A version that is not on npm yet makes the command fail on `npm view`; that is the case where `release.yml` publishes.)

## 2. Gather what's unreleased

```bash
git log --reverse --pretty="%H %s" ${last_tag}..HEAD -- . ':!CHANGELOG.md'
```

Read every commit — subject and, for anything non-obvious, `git show
--stat`/body. Drop pure noise from the list before classifying: `release:
vX.Y.Z (...)` commits (meta, not content), merge commits, and anything
already summarized inside a later "release:" commit's own history.

Bucket each real commit the same way `CHANGELOG.md`'s existing entries do:

- **Added** — a new command, flag, capability, or file format support.
- **Fixed** — something that was broken now isn't. Include the user-visible
  symptom, not just the internal cause, when the commit body has one.
- **Changed** — behavior changed but nothing was strictly added or fixed
  (renamed output, different defaults, internal-only rework like a lint
  migration).
- **Performance** — same behavior, measurably faster/cheaper.
- **Removed** / **Deprecated** — a command, flag, or config field taken away
  or on its way out. Rare; treat any hit here as a signal for §3.

A commit can land in more than one bucket (a fix that's also a behavior
change). Skip nothing — an empty bucket just doesn't get a heading.

## 3. Compute version options

This repo is pre-1.0, so SemVer's "major = breaking" gets folded into minor
per SemVer's own pre-1.0 carve-out — nothing here should ever propose a
`1.0.0` or a `0.x → 1.y` jump on its own; that's a milestone decision for
the user to raise, not to infer from commits.

- Any **Removed**/**Deprecated**, or an **Added**/**Changed** entry that
  breaks a previous command/flag/config shape without a compatible fallback
  → bump the **minor**, reset patch to 0.
- Any other **Added** entry, with no breaking one → bump the **minor**.
- Only **Fixed** / **Changed** (non-breaking) / **Performance** → bump the
  **patch**.

Compute this bump against `$last_tag`. Then reconcile with `$pkg_version`:

- If the computed target is `<= $pkg_version`, the already-decided bump
  covers it — offer `$pkg_version` as the release version.
- If the computed target is `> $pkg_version` (more landed after the version
  was bumped than the bump accounted for), offer **both**: `$pkg_version`
  as-is, and the higher computed version, and say concretely what's in the
  gap between them so the choice is informed, not a guess.

Present the option(s) with `AskUserQuestion` — the version number as the
option label, the bucket counts/highlights as the description. Don't pick
for the user even when there's only one sane option; confirming a version
number before it's committed is cheap and this step is exactly where a
human should have the last word on how a bump is framed.

## 4. Draft the CHANGELOG entry

Write it in the voice of the existing entries: a dated `## [X.Y.Z] - YYYY-MM-DD`
heading (the date the final is planned to ship; for a candidate, today), the bucket headings from §2 in the same order
(`### Added`, `### Fixed`, `### Changed`, `### Performance`), one bullet per
commit or small group of related commits, written for a reader who wants to
know what changed and why it matters, not a copy of the commit subject line.
Move the current `## [Unreleased]` content into this new section rather than
duplicating it, and leave a fresh empty `## [Unreleased]` at the top.
Add the new `[X.Y.Z]: .../compare/<last_tag>...vX.Y.Z` link at the bottom in
the existing list, and repoint `[Unreleased]` to
`.../compare/vX.Y.Z...HEAD`.

Show the drafted section to the user as a normal message before touching any
file — changelog wording is worth a read, not a rubber stamp, and this is
the natural point for them to fix a bullet or fold two together.

## 5. Apply, once the draft is approved

The release PR is "release: vX.Y.Z-rc.K (...)" for a candidate or "release: vX.Y.Z (...)" for a final.

**A candidate** (`-rc.1`: the CHANGELOG section is cut now; `-rc.2` and later: versions only):

- `package.json` `version` and the four `optionalDependencies` pins, and the four `platform-packages/*/package.json`,
  all `X.Y.Z-rc.K`.
- `CHANGELOG.md`: `## Unreleased` entries cut into `## [X.Y.Z] - YYYY-MM-DD` (the final's planned date; `plan` reads this
  heading for every `-rc.K` of X.Y.Z; fixes made during the candidate add lines under it). Add the compare link line.
- `@sproutboat/dev`: if `packages/dev` changed since the last final, its version is `A.B.C-rc.K` (`packages/dev/package.json`
  and the exact pin in the root `package.json`; K is the candidate in which it last changed). A plain, new `A.B.C` fails
  `plan`, because the final could not change it. If it did not change, leave the plain version.

**A final from a candidate** (the same files, the other way): every `-rc.K` becomes plain, `@sproutboat/dev` becomes
`A.B.C`, the CHANGELOG date is the real ship date. Nothing else changes: `git diff --stat vX.Y.Z-rc.K..HEAD` must list
only the manifests, `bun.lock`, `SURFACE.md` and `CHANGELOG.md` (the `plan` job checks it too).

Then, for either:

```bash
bun install            # regenerates bun.lock, which names the platform packages; src/lockfile.test.ts fails without it
bun run surface        # regenerates SURFACE.md against the new version banner
bun run typecheck
bun run lint
bun test
```

All of them must pass. CI on the tag only re-runs typecheck and test, not lint, so catching a lint
break here is the only place it gets caught before it is public.

```bash
git add package.json packages/dev/package.json bun.lock platform-packages CHANGELOG.md SURFACE.md
git commit -m "release: vX.Y.Z-rc.K (<one-line summary, same style as history>)"
```

Look at `git log --oneline --grep='^release:'` for the exact phrasing
convention (`release: v0.4.7 (deploy auto-provisions id-less storage bindings)`
etc.) before writing the summary.

## 6. Stop

Report the commit, and ask explicitly: tag and push now (fires the real
`npm publish`), or hold this commit for later. Do not proceed past this
point without an explicit yes in this turn: a prior "go ahead" on the
version or the changelog draft does not cover this step. An agent tags
only when the owner has said so for that tag; the owner decides the timing of every candidate and final.

## 7. Tag, publish, and record the release

Only after explicit confirmation, and after the release PR is merged (tag the merge commit on `main`):

```bash
git fetch origin && git checkout --detach origin/main   # or the merge commit
git tag vX.Y.Z-rc.K        # or vX.Y.Z for a final
git push origin vX.Y.Z-rc.K
```

Pushing the tag fires one workflow, `release.yml`, which does everything: it builds the four platform executables,
verifies the darwin ones, publishes the platform packages, `@sproutboat/dev` (when its version is new) and `sproutboat`
under the right npm dist-tag (`next` for a candidate, `latest` for a final), waits for the registry, creates the GitHub
release with the CHANGELOG section and `SHA256SUMS` (a pre-release for a candidate, Latest for a final), and smoke-tests
the published package. **Do not create the GitHub release, publish to npm or move a dist-tag by hand**: a hand-made
`gh release create` is how a candidate would become Latest. Watch it:

```bash
gh run list --repo sproutboat/cli --workflow=release.yml --limit 1
gh run watch --repo sproutboat/cli <run-id>
```

If a job fails, re-run the failed jobs (every publish skips what is already on npm and the release step edits an
existing release). Never retag or republish a candidate or a final: fix forward on main and cut the next candidate. A
failed publish after a real tag push needs the user's judgment on whether to fix forward or investigate the tag.

`bunx`/`npm install` can lag the registry for a few minutes after a real
publish, longer for the platform binary packages (10MB+ tarballs) than for
the plain `sproutboat` JS package: a 404 or a resolved-but-stale version
right after this step is very likely propagation lag, not a failed publish.
Poll `https://registry.npmjs.org/<pkg>/<version>` for a 200 before
concluding otherwise, and re-run with `bun install --no-cache` (bun's own
package-metadata cache lags separately from the registry).

After a candidate, check `npm view sproutboat dist-tags`: `latest` is still the previous final and `next` is the
candidate. Then run the candidate checklist from AGENTS.md "Releasing": a fresh install, an upgrade from the previous
release, and `sproutboat deploy --host` against the matching sproutd (with an upgrade of its installed service from the
previous release). Install the candidate by its exact version.

## 8. Check sibling repos (after a final, not after a candidate)

A toolchain/runtime-driven release here almost never stands alone:

- **Check the platform repo** (`sproutboat`) for the same stale
  `@sproutboat/toolchain`/`@sproutboat/runtime` pin and cut a matching
  release there too (its own `release` skill) — the platform and the CLI
  should land on the same toolchain/runtime version, not drift.
- **Check `sproutboat-site`**'s `sproutboat` devDependency pin
  (`sproutboat-site/package.json`). It deploys itself with
  `bunx sproutboat deploy`, so a stale pin there means the flagship demo
  silently keeps running an old CLI after this release ships. Bump it,
  `bun install`, `bun run build` to confirm it still compiles, then
  `bun run deploy` (it builds and deploys in one step — no separate tag).
- **Check `dogfood/kitchen-sink/package.json`** (this repo). Its `sproutboat`
  devDependency is an exact pin, so `bun run deploy` there never picks a stale
  cached CLI. Bump it in the release PR; it can only be installed once the
  version is published.
