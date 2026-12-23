# Agent instructions

## Writing: no em dashes

Do not use em dashes (`—`) in docs, READMEs, code comments, commit messages, or
issues. Use a colon when what follows explains what came before, a semicolon
when two clauses are balanced, a full stop when the second half can stand
alone, or commas for an aside.

An em dash is almost always one of those three doing a worse job, and a page of
them reads as machine-written.

## Comments

**Comments only say what the code cannot.** Make the code clear instead: a good name beats a comment. Keep a comment only for a non-obvious why (an outside constraint, a workaround, a security or privacy invariant, a choice someone would otherwise "fix", an issue reference), at most 3 lines. `sproutboat/max-comment-lines` (`.oxlint/sproutboat`) fails anything longer in `bun run lint`, except `SAFETY:` comments and tool directives.

Files whose bytes feed a build or generation identity, are injected into compiled apps, are copied into user projects or must stay verbatim are exempt in `.oxlintrc.json`: a comment edit there changes an identity or someone's project. They are `src/build.ts`, `sqlite.ts` and `packages/dev/src/compile.ts`, `bearssl.ts` and `toolchain.ts` (hashed by `integrationIdentity()` into the compile key), `src/node-shims.ts` and `bundle.ts` (shims injected into the app bundle), `templates/**` (copied into projects, embedded in `src/templates-embedded.ts`), `examples/*/**`, `dogfood/**`, `bench/**`, `test/fixtures/*/src/**`, and `test/fixtures/runtime-comparison/**` (apps and benchmark inputs that are built and compared, or hashed into reports). `types/**`, `vendor/**`, `test/fixtures/workers-verbatim/**` (Cloudflare's example source, unedited) and `src/templates-embedded.ts` are not linted at all.

A comment-only change is checked with `bun run check:comments` (necessary, not sufficient: types are erased before the comparison, so `tsc --noEmit` must also pass and any type or declaration change needs a manual look): every MODIFIED source file (.ts/.tsx/.js/.mjs/.cjs) must transpile byte-identical to `origin/main`. It does not compare added files, and fails on deleted or renamed ones; review those by hand.

## Tooling

Pinned once here, so a bump is one decision (sproutboat/cloud#327). CI pins Bun 1.5.0; cli, cloud, packages and ikada
share `@oxlint/plugins` for the custom JS plugin rules loaded by `bun lint`. Exact versions live in `package.json`, and
CI installs from the lockfile.

| Tool | Pin |
| --- | --- |
| Bun | 1.5.0 |
| `@oxlint/plugins` | 1.97.0 |
| TypeScript | 7.0.2 |
| lefthook | 2.1.14 (pre-commit: `bun fmt --staged`, then whole-tree `bun lint`) |

`bun lint` reads `.oxlintrc.json`, runs the correctness rules as errors with unused disable directives reported, and
loads the anti-slop and sproutboat JS plugins. No preset, no off-list, no baseline. A genuine false positive gets an
inline `oxlint-disable-next-line <rule> -- <reason>`. `bun fmt` reads `.oxfmtrc.json`. The anti-slop rules
(`tools/oxlint/anti-slop`, see its `PROVENANCE.md`) are all on at error. Type-aware rules come later, one rule at a
time once the tree is at zero for it. `bun run typecheck` still runs `tsc --noEmit` until the published
`@sproutboat/toolchain` package drops unused `@ts-expect-error` comments that `bun check` reports.

## Before claiming something works

`bun test`, then both conformance harnesses:

    bun dogfood/kitchen-sink/harness.ts             # broker backend
    bun dogfood/kitchen-sink/harness-standalone.ts  # one binary

They exist because there are two implementations of the binding ops. A change
that passes one and not the other is drift, not a flake.

`bun run examples` builds the examples, the starters in `templates/`, the dogfood apps and the plain-Workers
fixtures, and drives them (each starter by running its own tests against the standalone binary). The
website's support table links to these, so a broken one makes the table lie.
It runs four at a time; `SMOKE_CONCURRENCY=1 bun run examples` runs them one
by one.

All three drive a native child through `test/fixtures/lib/harness.ts`, which gives
every HTTP and raw-socket operation a deadline and records the current step
before it starts. A stalled response, a readiness failure, a slow build or a
child that exits mid-request fails with the step, backend, runtime and
toolchain versions and the child's recent stderr (declared secret values
removed), then stops only that run's own children and removes its temp dir.
Interrupting with Ctrl-C or SIGTERM does the same. Tune the deadlines in
milliseconds with `SB_HARNESS_REQUEST_TIMEOUT_MS` (default 30000),
`SB_HARNESS_READY_TIMEOUT_MS` (20000) and `SB_HARNESS_BUILD_TIMEOUT_MS`
(900000); `SB_HARNESS_VERBOSE=1` prints each step as it starts.

## The dev engine package

`packages/dev` is `@sproutboat/dev`, a workspace package that `sproutboat dev` and other tools (Alchemy's provider) run on: the compile, toolchain and BearSSL code, the stable proxy and candidate swap, and `createDevEngine`. `bunfig.toml` pins the hoisted linker because the workspace would otherwise switch Bun to isolated installs. Its version is exact in the root `package.json`; bump both together, and `release.yml` publishes it before the CLI when that version is new.

**Any change under `packages/dev` that ships (everything in `files`: `src` without tests, `vendor`, the README) needs a version bump of `@sproutboat/dev`** (patch for a fix, minor for a feature), in the same PR: both `packages/dev/package.json` and the exact pin in the root `package.json`, then `bun install` for `bun.lock`. The CLI bundles the engine code of the commit it is built from, but library users get what is on npm under that version. When the version is already on npm, `release.yml` runs `tools/check-published-package.ts`, which compares the files `npm pack` would publish with the registry's tarball and fails the release on any difference, so a forgotten bump stops the release instead of shipping stale code. Run `bun tools/check-published-package.ts packages/dev` yourself before tagging.

## Releasing

**Real keychain gate.** No test can prove the OS keychain: the tests use an in-memory keychain or the plain file, and the fake Cloud is not the real one. Before any release that changes login, the key store or key names, a person runs `scripts/keychain-check.sh <ref>` on a real Mac against the real Cloud: it clones that ref, runs `login`, `whoami`, `profile list` and `logout`, and prints where each key is, never a key. A failed or skipped run blocks the release. Never point a test or an agent at the real keychain: `Bun.secrets` is not scoped by `HOME`.

**When a release is cut (owner decision 2026-12-23).** No CLI release straight after a fix. Fixes collect on main. When there is a batch, it gets a release candidate (rc), the rc is tested, what the test finds is fixed (another rc), and only then is the final released, as for sproutd. The CLI final and the sproutd final go out together, with one set of posts. A patch release in between is only for a bug that stops people from installing, building, deploying or running dev. An agent pushes an rc or a final tag only when the owner has said so for that tag.

**Tags.** `vX.Y.Z` is a final release and `vX.Y.Z-rc.K` a candidate for it (K from 1, no leading zero, lower-case `-rc.`). Nothing else is a release tag: `release.yml` fails at `plan` on `-beta.1`, `-rc.0`, `-RC.1` or build metadata, so nothing defaults to a final. A candidate publishes every package under the npm dist-tag `next`, never `latest`, and its GitHub release is a pre-release that is not Latest. `npm i -g sproutboat` and the update check (which asks npm's `latest`) never see it; it is installed by its version, `npm i -g sproutboat@X.Y.Z-rc.K` or `npx sproutboat@X.Y.Z-rc.K`. `next` can name an older candidate after the final (a Trusted Publishing run has not been shown to be able to move dist-tags), so always name the exact version. The CLI has no installer of its own: the `install.sh` in `docs/deploy-host.md` is sproutd's.

**Preparing a candidate.** A "release: vX.Y.Z-rc.1" PR, like a release PR, with the versions in the tree because `bun install --frozen-lockfile` and the npm tarball read them: `version` and the four `optionalDependencies` in `package.json`, the four `platform-packages/*/package.json`, `bun.lock`, `SURFACE.md`, and the CHANGELOG `## Unreleased` entries cut into `## [X.Y.Z] - YYYY-MM-DD` (the planned ship date; `plan` reads that heading for `-rc.K` tags, or a `## [X.Y.Z-rc.K]` one if you add it). `@sproutboat/dev`: when it changed since the last final, its version is `A.B.C-rc.K` (in `packages/dev/package.json` and the exact pin in the root `package.json`; K is the candidate in which it last changed). A plain `@sproutboat/dev` version that is not on npm fails `plan` and `publish-dev` in a candidate, because the final could not change it. When it did not change, its plain version stays and the candidate skips it. Tag the merge commit `vX.Y.Z-rc.1`. A fix found by the test is a normal PR to main (CHANGELOG line under `## [X.Y.Z]`), then a "release: vX.Y.Z-rc.2" PR that changes the versions only (the rc number, and the dev rc number if the engine changed). While a candidate is being tested, only its fixes merge to main.

**Cutting the final from it.** A "release: vX.Y.Z" PR on top of the last candidate that changes the versions only: every `-rc.K` becomes plain (CLI, platform packages, pins, `@sproutboat/dev` as `A.B.C`), then `bun install` and `bun run surface`, and the CHANGELOG date if it ships on another day. Nothing else: for a final tag with candidates, `plan` compares the commit with the last `vX.Y.Z-rc.*` tag and fails when any file other than the lockfile, `SURFACE.md`, the CHANGELOG and the version fields of the manifests differs. By hand: `git diff --stat vX.Y.Z-rc.K..HEAD`. The final is built again (the version is inside the executables and the packages, so the bytes are not the candidate's), and it is released as before. A candidate that fails, or turns up a bug, is never moved or re-tagged: fix on main and tag the next one.

**What the workflow does.** Pushing the tag is the last manual step: `release.yml` does the rest, in order, and nobody touches it. The jobs behave the same for both kinds of tag, except where a candidate is named:

- `plan` (`tools/release-plan.ts`) checks the tag shape, every package version, the optional-dependency pins, `@sproutboat/dev` against the kind of release (above), the CHANGELOG section, and, for a final with candidates, that it is the last candidate with plain versions. It writes the release notes (a candidate's say it is a pre-release and how to install it) and the outputs `kind` (`rc` or `final`) and `npm_tag`. `check` runs typecheck and tests; `build` makes the four platform executables (all on Linux; the two darwin ones are cross-built). `--version` prints the version of the tag, `-rc.K` included.
- `verify-darwin` blocks the release unless each darwin executable has the right Mach-O architecture and an intact code signature: it parses, every page hash matches the file, and the signature ends the file (`tools/verify-darwin-binary.ts`). Both darwin builds must pass. It writes `SHA256SUMS`. It does not depend on the kind of release.
- `publish-platform` publishes the four `@sproutboat/cli-<os>-<arch>` packages and `publish-dev` publishes `@sproutboat/dev` when its version is new, both through `tools/npm-publish-once.ts --kind <rc|final>`. That tool takes the dist-tag from each package's own version (`next` for `-rc.K`, `latest` for a plain one) and always passes `--tag`; it refuses a candidate version in a final release, and a plain version a candidate release would publish. `wait-npm` then polls the registry until it serves every one of them (npm takes 6 to 20 minutes), because `sproutboat` pins them exactly. For a candidate it also fails if any of them is npm's `latest`.
- `publish-cli` publishes `sproutboat` the same way, `wait-cli` waits for it (and, for a candidate, checks `latest` again), `github-release` creates the release from the CHANGELOG section with `SHA256SUMS` attached (`tools/github-release.ts`: a final is marked Latest, a candidate is `--prerelease --latest=false`), and `smoke` runs `npx sproutboat@X.Y.Z --version` (the exact version, so a candidate works), then a cold first build from `init` through `npm install` and the default target. `tools/release-workflow.test.ts` fails if the workflow publishes or releases outside those two tools, or if any candidate version could get `latest` or a Latest release.

Every publish skips a version that is already on npm, and `github-release` edits a release that exists, so after a failure (a leg, a timeout in a wait job) **re-run the failed jobs, or the whole run**; never cancel it and publish by hand. A candidate that failed after some packages were published is not re-tagged: re-run it, or fix on main and cut the next candidate. Run `bun tools/check-published-package.ts packages/dev` before tagging when `packages/dev` changed and its version is plain.

**The candidate checklist.** Before the owner decides on the final, on a clean machine (a new boat VM, or a Mac with a fresh `HOME`, `SPROUTBOAT_TOOLCHAIN_CACHE` and no `~/.config/sproutboat`), with the candidate installed by its exact version. The machine runs the current Bun release (and, for the sproutd build paths, also the Bun that sproutd's installer pins), not only the Bun the CLI's CI pins, and each sproutd build path (`build --target sproutd`, `deploy --host --build local`, `--build box`) is run with and without a `bun` on PATH. CI's `sproutd build paths (Bun lanes)` job (`scripts/sproutd-bun-lanes.ts`) already runs `build --target sproutd` and `deploy --host --build local` against the latest sproutd release with the kit's Bun, the newest Bun release and no `bun` on PATH; `--build box` and a real ssh box stay on this list:

1. Fresh install: `npm i -g sproutboat@X.Y.Z-rc.K`; `sproutboat --version`; `sproutboat init hello -y`, `cd hello`, `npm install`, `sproutboat build --standalone` (add `--target host` on a machine that is not Linux x64), then `sproutboat run --port 8787` and request it: `run` needs a standalone build, and `init` has no `hello` template (`--list-templates` prints them). `npm view sproutboat dist-tags` still has `latest` on the previous release. (A new project pins `sproutboat` as `^X.Y.Z-rc.K`, which also takes the final.)
2. Upgrade from the previous release: install `sproutboat@latest` (the previous final), log in and build a project with it, then `npm i -g sproutboat@X.Y.Z-rc.K` over it. The saved login, `whoami`, `profile list` and a rebuild of that project still work. When the release changes login or key names, also the real keychain gate above.
3. `sproutboat deploy --host` with this CLI against the matching sproutd candidate, on a Linux box: install the previous sproutd release and its service (`curl -fsSL https://sproutboat.com/sproutd/install.sh | sh`, `sproutd service install`), then upgrade the box the way the sproutd candidate says (the installer with `SPROUTD_VERSION=<the matching sproutd rc>`, then `sproutd service install` again) and check the installed service came back on the new version. Then `sproutboat deploy --host` an app, request it, deploy a second version, `sproutboat rollback --host`.

**The docs are part of the candidate.** While it is tested, record for every CHANGELOG entry of the release which docs page covers it, or why none needs to. Write the docs pull request then, and merge it together with the release post. The same pull request adds to the docs' upgrade page what the release needs a user to do (sproutd and CLI, newest first, only actions), and notes "since VERSION" on new features. The docs have one copy, for the newest release. A release is not announced until the docs check passes: a script in the docs repository fails when the docs do not name the latest sproutd and CLI versions, or when a command listed by `--help` is absent from them (benchmark pages are left out, their versions are historical).

Both products' candidates are tested together; the finals go out together after both pass.

To try the whole flow without publishing, start `release.yml` by hand (Actions -> release -> Run workflow, or `gh workflow run release.yml --ref <branch> -f tag=vX.Y.Z`): `publish` is off by default, and then every job runs except the npm publish, the GitHub release and the wait for versions that were never published; the log of the publish and release steps shows the exact `npm publish ... --tag` and `gh release` commands a real run would make. The code comes from the tag and the helpers in `tools/` from the commit the workflow runs on. To try a candidate before its tag exists, add `-f ref=<branch or sha>` with the candidate's versions and `-f tag=vX.Y.Z-rc.K`: the code then comes from `ref`, and `plan` refuses it when `publish` is on. `macos_runner` builds the darwin packages on `macos-15` instead. A repository variable `RELEASE_MACOS_SMOKE=true` adds a non-blocking `--version` run of the darwin-arm64 executable on a real Mac (a queued macOS job holds the run open, so it is off by default).

**Trusted Publishing is bound to the file name `release.yml`**: each of `sproutboat`, `@sproutboat/dev` and the four `@sproutboat/cli-<os>-<arch>` packages needs, on npmjs.com (package -> Settings -> Trusted Publisher), owner `sproutboat`, repo `cli`, workflow `release.yml`. The four platform packages used to name `release-platform-packages.yml`, which no longer exists. A publish that answers 404 or an OIDC error means one of them still names the old file.

**Darwin signatures**: Bun writes a fresh ad-hoc signature into a `bun-darwin-arm64` executable itself, but only for arm64 (`src/exe_format/macho.rs`); a `bun-darwin-x64` one keeps the template's Developer ID signature, which stops matching once the app is appended. `scripts/build-cli.ts` therefore re-signs the x64 executable ad hoc with `tools/sign-darwin-adhoc.ts` (a TypeScript signer: no Developer ID, no certificate, runs on Linux, same CodeDirectory shape as Bun's arm64 one), and `verify-darwin` fails the release if either signature is not intact. Releases up to 0.76.0 ship the stale x64 signature, so dispatching a tag older than that change fails `verify-darwin` on x64.

## Testing unreleased `@sproutboat` packages

To run the CLI against local `@sproutboat/runtime`, `toolchain` or `wire`
changes, use `scripts/with-local-packages.ts` rather than moving
`node_modules` entries by hand. It symlinks
`<sproutboat/packages>/packages/<pkg>` over `node_modules/@sproutboat/<pkg>`,
runs the command, and always puts the originals back, also when the command
fails or is interrupted:

    # all three packages that exist in the checkout
    bun scripts/with-local-packages.ts ../sproutboat-packages -- bun run kitchen-sink

    # just some of them
    bun scripts/with-local-packages.ts ../sproutboat-packages --only runtime,wire -- bun run examples kv d1

Run `bun install` in the packages checkout first: the linked packages resolve
their own imports from there. The script refuses to run in the main checkout
while it has uncommitted changes, so do this from a worktree
(`git worktree add /tmp/sb-cli-local origin/main`, then `bun install
--frozen-lockfile` in it).

## Compiler gaps

The canonical notes are in
[`sproutboat/sproutboat:patches/upstream/README.md`](https://github.com/sproutboat/sproutboat/tree/main/patches/upstream).
Read them before working around a Porffor gap: Proxy, Web Crypto, streams and
the zod init crash are recorded there with issue numbers.

A finished draft in those notes, even one with a verified repro, is not
authorization to open it on the real `CanadaHonk/porffor` tracker. Filing
there is outward-facing and effectively irreversible, so always stop and ask
a human first, immediately before the `gh issue create` call, even if told
earlier in the conversation to "file it." An agent skipped that check once
(sproutboat/sproutboat, 2026-09-13) and the issue had to be closed with an
apology; don't repeat it.

When reducing a compiler bug, delete the binary before every compile and bind
port 0 for a free port. A stale binary answering for a failed build, or a port
collision with a leftover server, has produced false conclusions here twice.

## Command output: status lines, `--verbose`, `-q`

A command that does several steps prints one status line per step, like cargo or
Kamal. `deploy --host` and `rollback --host` are the first to do it; the other
commands follow as separate changes, one at a time.

- **Default: status lines.** Each line is a symbol, the step, and a value, with
  the step padded to one column: `✓ built            7.6 s`. No sentences, no
  semicolons, no explanations. A failure is a `✗` line, then the one indented line
  that says why. `↩` marks a step taken back, `!` a warning, `-` a skipped step,
  `…` a wait that would look stuck (`… first build      downloading the toolchain`,
  printed only when a download happens).
- **`--verbose` brings back the detail**: the long report, paths, hashes and
  notes the default leaves out. Every line of the default still prints.
- **`-q` / `--quiet` prints errors and the final line only**, so a script sees the
  failure and, on success, the one line that says what is live.
- **Explanations live in `--help` and in the docs**, never in the default output.
- **Piped output is the terminal output without colour**: the same text and the same
  symbols (`✓ ✗ ↩ →`), no word substitution. Colour follows `src/style.ts`: a TTY and
  no `NO_COLOR`. Failures and warnings go to stderr, the rest to stdout.
- **Exit codes never depend on `--verbose` or `-q`.**
- **Build the lines in one place** (`src/host-output.ts` is the model): formatting is
  a pure function of the step and the style, so a test asserts the exact lines for
  the default, `--verbose` and `-q` without a terminal.
- **Flags are the same CLI-wide, like npm, bun and wrangler.** `-v` / `--version` print
  the version on every command; verbose is the long `--verbose` only, with no short
  flag; `-q` / `--quiet` is the quiet one. A command never gives `-v` another meaning.
