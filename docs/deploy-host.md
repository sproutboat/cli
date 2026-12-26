# Deploying to your own server

`sproutboat deploy --host user@box` builds the app on the server by default and puts it
live on one Linux server that runs [sproutd](https://github.com/sproutboat/sproutd), like
Sproutboat Cloud does. It uses your own `ssh` (your config, keys and jump hosts), stores
nothing, and never needs root. When the server cannot compile, or when you ask for it, the
build runs on your machine instead (below). `sproutboat rollback --host user@box` goes back to the release before
the live one.

`--host` exists on `deploy` and `rollback` only. `dev` has no `--host`.

## Set up the box once

On the server, as the user that will own the apps (not root):

```sh
curl -fsSL https://sproutboat.com/sproutd/install.sh | sh
sproutd service install
```

The first line installs sproutd. The second sets up a systemd user service that serves
`~/.local/share/sproutd/apps` on `127.0.0.1:8787`. It prints one line
to run with sudo (`sudo loginctl enable-linger $USER`) when the service should
survive a logout and start at boot. To upgrade the box later, run both lines again. The box needs a Linux x86-64 or arm64 (aarch64) system with
glibc and systemd, a POSIX login shell, and `curl`, `tar`, `sha256sum` and `flock`
(util-linux), which a stock server has. arm64 needs sproutd 2026.12.18 or later, the first
release with arm64 builds (see [arm64 servers](#arm64-servers)). Any other system, 32-bit ARM
included, is refused before anything is built or copied.

To build on the box, the install must include the compiler (the default; `--no-bun` makes a
serve-only install without it), which needs `unzip` on the box when the installer unpacks
Bun, and the first compile downloads about 455 MB of Zig, so the box needs outbound access
for that once. It also needs `systemd-run` (any systemd box has it) and, free, about 1.5 GiB
of memory. A box that lacks any of these builds on your machine instead.

### arm64 servers

Since sproutd 2026.12.18 the installer sets up an arm64 (aarch64) box the same way, with the
release's arm64 files. `deploy --host` reads the box's architecture in its first check and builds
for it: on the box with the box's own kit, or here with the release's arm64 kit
(`sproutd-kit-<version>-linux-arm64.tar.gz`, cached apart from the x86-64 one). A build here checks that
`module.so` is an ELF for the box's architecture before anything is copied. A rollback only relinks a
release that was built for that box, so it needs nothing more.

To build the folder yourself for an arm64 server:

```sh
sproutboat build --target sproutd --arch arm64 --kit 2026.12.23
```

`--arch` takes `x64` (the default, whatever machine builds it) or `arm64`. A release before
2026.12.18 has no arm64 kit, and asking for one says so.

## Deploy

```sh
sproutboat deploy --host me@box
```

In this order:

- It connects once and checks the box: Linux x86-64 or arm64, the service is installed and
  answers, it can reload one app, and which sproutd version runs.
- It reads who owns the app (`.owner`) and takes the app's lock.
- It decides where to build (below): on the box, or here.
- On the box: it bundles your handler here, sends the project (the bundle, your wrangler
  file with `main` pointing at it, and the assets folder) to `<sproutd folder>/builds/<name>/`
  outside the apps folder, and runs `sproutd build` there with the box's own Bun and kit.
  The compile runs under `systemd-run --user --scope -p MemoryMax=<cap>` and holds a
  box-wide build lock, so two apps never compile at once. It writes `releases/<time>.tmp`,
  and the CLI copies the kept bundle and the assets in, checks the sha256 of `module.so`
  and of the bundle again and renames the folder to `releases/<time>`. The build folder
  is removed on every way out.
- Here: it compiles the same staged project with the sproutd kit of the box's version for
  the box's architecture (`--kit <dir | version>` picks another), copies `releases/<time>/`
  (`module.so`, your wrangler file, `build.json`, the assets folder and the kept bundle) to
  the app's folder over a tar stream, checks the sha256 of the module and the bundle on the
  box, and renames the release into place.
- It switches the `current` link by rename and asks the daemon to reload that one
  app (`POST /reload/<name>` on the operator API).
- It waits for the verdict. A new version that passes ends with `✓ live`. One that
  fails prints `✗ health check` and `↩ rolled back`, and exits 1 with `current`
  linked to the release that serves again.
- A port the daemon refused is a warning, not a failure. If the app's `dev.port` is
  below 1024, held by another app or by another program, the daemon deploys the app
  all the same and serves it by hostname. The CLI prints `! port 8788 refused: held by app "api"; app "web" cannot have it`
  and the deploy ends with `✓ live` (`-q` hides the line, like every warning). A
  `dev.port` equal to the daemon's own port (Wrangler's 8787 on a default serve) is
  no refusal and prints nothing here. An older daemon has no
  per-app port, so it sends no `warnings` and nothing changes.
- It keeps the last 5 releases.

The daemon judges a new version by its first requests and rolls it back by itself
when 3 of the first 5 fail. A quiet app gets no requests, so the CLI sends up to 5
itself, to the app's first route host (or `<name>.localhost`) at `--probe-path`
(default `/`). `--no-wait` skips the requests and the wait. The first deploy of an
app has no earlier version to go back to: if its requests fail, the CLI says so and
exits 1 but leaves the release linked.

## The wrangler file

`deploy --host` reads the project's `wrangler.json`, `wrangler.jsonc` or `wrangler.toml`, the first
of them in that order, as Wrangler does. A `wrangler.toml` needs sproutd 2026.12.14 or newer on the
box (its kit is what reads the file); an older box is refused before anything is built or copied.

- Both sides compile the same staged project: the bundle, `worker.js`, and the wrangler file beside
  it. A `wrangler.json` or `wrangler.jsonc` goes as it is, with `main` set to `worker.js` and the
  comments kept. A `wrangler.toml` goes as the `wrangler.jsonc` the kit would write for it: the same
  tables as JSON, `main` on the bundle. A TOML date or time (an unquoted
  `compatibility_date = 2026-11-22`) cannot become JSON without changing its meaning, so it is refused
  with its key: put it in quotes.
- The kit writes `wrangler.jsonc` whatever the staged file's name was, and that is the file the
  release carries. The daemon reads that and `module.so`. A string `vars` value is read from it when
  the daemon starts the app, not compiled in.
- The release also keeps the staged project itself, in `.sproutboat/bundle/` (see "What a release
  keeps").

## Static assets

An app with `assets` in its wrangler file deploys the same way from either build. The folder must sit
inside the project (the release carries it at the same relative path), sproutd serves its files before
the Worker runs, and `env.ASSETS` reads a copy that the build bakes into the module, so a change to a
file in the folder is a new module and a new release. A rollback brings the old files back with the old
module. An assets-only project and an assets folder inside `dist/` are built here (see below). The
folder cannot be the project root, or be in `.sproutboat/`: that folder of a release holds its bundle.
Builds, `dev`, Cloud deploys and `deploy --host` stop with an error when the assets folder holds
`module.so` or `.module-cache.json`, which an earlier build wrote there. The error lists the build
files present; delete them and run the command again.

Since sproutd 2026.12.18 a service without `--experimental` serves an app with `assets`, except one
whose assets folder has `_headers`, `_redirects` or `.assetsignore` at its root, or whose wrangler
file sets `assets.base_path` or another `assets.*` field that sproutd does not serve. Before
2026.12.18 it serves no app with `assets` without the flag, which also lets in the `services` and
`analytics_engine_datasets` fields that it serves in part. The unit that `sproutd service install`
writes has no such flag and the command has no option for one, so on a box set up as above the daemon
refuses such an app when the deploy reloads it, whichever side built it. With sproutd 2026.12.14 that
looks like this:

```
assets-box → me@box (sproutd 2026.12.14)
✓ built            on box · 3.4 s
✓ release          20261214T164136Z
✗ reload           the daemon refused the module
  .../assets-box/current/wrangler.jsonc: `assets` is only partly served (...): start `sproutd serve --experimental` to use it
  the service on this box runs without --experimental, so this sproutd (older than 2026.12.18) serves no app with `assets`: ...
↩ rolled back      app folder removed
```

The previous release (or, for a first deploy, no folder at all) is what is left, and the exit code is 1.
The CLI never edits the service. To allow such an app, the operator on the box adds the flag with a
systemd drop-in, which copies the unit's own `ExecStart` line and appends the flag:

```sh
mkdir -p ~/.config/systemd/user/sproutd.service.d
{ echo '[Service]'; echo 'ExecStart='; echo "$(systemctl --user cat sproutd | grep -m1 '^ExecStart=') --experimental"; } \
  > ~/.config/systemd/user/sproutd.service.d/experimental.conf
systemctl --user daemon-reload
systemctl --user restart sproutd
```

- The restart is a restart of every app on the box, like upgrading sproutd, not a swap.
- `sproutd service install` leaves the drop-in alone, and an upgrade keeps it, because `ExecStart`
  goes through `current`. The drop-in holds a copy of the line, though: after `sproutd service install
  --listen ...` with another address, change the drop-in too.
- `_headers`, `_redirects`, `.assetsignore` and `base_path` are not applied by sproutd.
- To go back to a stock service, delete the drop-in file and restart.

## Where it builds: on the box or here

By default the box compiles. The CLI bundles your handler with the same bundler a local
build uses (so a dependency that reaches for a Node API fails here, as it does anywhere,
and the box needs no `node_modules` and no registry), and `sproutd build` on the box
turns the bundle into `module.so`. A build here compiles that same bundle with the kit,
so both sides compile one thing, and a build that falls back from the box compiles the
bundle the box was sent. A build here goes to `.sproutboat/sproutd-build/`, and `dist/` is left alone.

| | On the box (default) | Here |
|---|---|---|
| Needs on your machine | `ssh`, `tar`, the CLI | the sproutd kit and its Zig (about 455 MB) |
| Load on the server | one compile, 3 to 13 s, about 1 GiB at its peak, the rest of the box unaffected | none, only the copy |
| Memory the box needs | about 1.5 GiB free, and a cap for the compile | none |
| Which kit compiles | the one that installed the box's sproutd | the kit of the box's version, downloaded here |

Measured on a 4 vCPU box with sproutd 2026.12.14: a warm compile of a small app takes 3 s,
a Hono app with KV 6 to 7 s, a 2.6 MB module 10 to 13 s, and the very first one 53 s
because it downloads Zig. The memory peak was 0.8 to 1.0 GiB, and a running app's
latency did not move (p99 0.5 ms before, 7.5 ms at worst during a cold compile). Large
apps (Effect or Alchemy-sized) may need more than the 1 GiB the cap leaves a small box;
the cap is the box's free memory minus 512 MiB, between 1 and 3 GiB. On a 1 GB server
there is no room next to the daemon: it builds here.

### How it chooses

The CLI asks the box, in its one probe, whether it has the compiler (Bun and the kit
under the sproutd install the service runs), `systemd-run`, and how much memory is free
(`MemAvailable`, and the lowest `memory.max` on the user's cgroup path). It builds on the
box when all are there and at least about 1.5 GiB is free. Otherwise it builds here and
prints one line that says why:

```
! build on box     not possible: serve-only install
```

The reasons are `serve-only install`, `no systemd-run on the box`, `1.2 GiB free, needs 1.5 GiB`,
`install layout not recognised`, `assets-only project` and `assets folder is dist/`. A compile
that the box killed with a signal (exit 143 or 137, an out-of-memory kill) also goes on
locally, with `! build on box     killed (exit 143), probably out of memory`.

A compile that sproutd refuses (exit 1 or 2, a binding it has no engine for, a module it
cannot compile) fails with that exit code and does not fall back: building here would
only say the same thing a second time.

### Forcing a side

- `--build box` always builds on the box. It fails, and says why, when the box cannot
  compile (nothing is staged or locked), and it does not fall back when the compile is killed.
- `--build local` always builds here, with no warning line, on a box that could compile too.
- `--kit <dir | version>` builds here with that kit, so it cannot be combined with `--build box`.

A rollback does not build, so `rollback --host` has no `--build`: it relinks a release that
is already on the box.

## What it prints

One status line per step: a symbol, the step and a value. A deploy that works:

```
hello → me@box (sproutd 2026.12.14)
✓ built            on box · 6.8 s
✓ release          20261214T104736Z · b4c5d6e
✓ health check     5/5 requests ok
✓ live             20261214T104736Z · b4c5d6e · deployed now
```

`built` says where the build ran (`on box` or `locally`). `release` is the release the box
built in place; a local build prints `copied` there instead, because it sends the files. Both
end with the commit the project was at (see "Which commit is live" below).

A deploy that the daemon rolls back:

```
hello → me@box (sproutd 2026.12.14)
✓ built            on box · 6.8 s
✓ release          20261214T104736Z · c7d8e9f
✗ health check     3/3 requests failed
↩ rolled back      serving 20261214T104720Z · b4c5d6e · deployed 12 min ago
```

A box that cannot compile, so the build runs here:

```
hello → me@box (sproutd 2026.12.14)
! build on box     not possible: serve-only install
✓ built            locally · 7.6 s
✓ copied           20261214T104736Z · b4c5d6e
✓ health check     5/5 requests ok
✓ live             20261214T104736Z · b4c5d6e · deployed now
```

The header names the app, the box and the sproutd version of the box. The marks
mean:

- `✓` the step went through.
- `✗` the step failed. The lines after it, indented, say why.
- `↩` the step was taken back: `rolled back` after a deploy, `restored` after a
  rollback that failed.
- `!` something to look at that did not stop the run, such as `takeover`, a
  missing secret under `--dry-run`, or `no rollback` on a first deploy whose
  requests fail (nothing earlier to go back to, so the release stays linked).
- `-` the step was skipped (`health check` with `--no-wait`).
- `…` a wait that would look stuck: `first build`, while the toolchain downloads.
- `!` also means a build that fell back from the box (`build on box`).

`health check` counts the CLI's own requests (up to 5), and the daemon's judgment
shows up in the same line: `3/3 requests failed` means the daemon rolled the
version back after 3 failures. `unchanged` replaces `live` when the box already
serves the same module.

Two flags change how much is printed:

- `--verbose` (no short flag) adds the detail: the box and its system, the app and its
  releases, where the build runs and the memory cap, the build report (on the box: the
  build folder, the tail of sproutd's output and the module's sha256; here: the kit path,
  the folder and files, the module's size and sha256, and the note that the first compile
  downloads about 455 MB of Zig), the files copied, the probe's address, and what the
  daemon said in its own words.
- `-q` (`--quiet`) prints only errors and the last line: `✓ live`, or the `✗`
  and `↩` lines when it failed.

`--verbose` and `-q` cannot be combined. `-v` is `--version` on every command, as in
npm, bun and wrangler, so `deploy --host me@box -v` prints the version and deploys nothing.

The first build with a kit version downloads its toolchain (about 455 MB of Zig), which
takes from seconds to minutes. Then one more line says so, so the wait does not look stuck:

```
hello → me@box (sproutd 2026.12.14)
… first build      downloading the toolchain
✓ built            on box · 53.4 s
```

On the box it prints when the box's Zig cache (`~/.cache/sproutd`) has no kit yet; here, when
the kit or its Zig is not in the cache and `SPROUTD_ZIG` is not set. The kit seeds its Zig from
`~/.cache/sproutboat/zig-archive-0.16.0-<arch>-<os>.tar.xz`, the archive a standalone `build` keeps there
(and the CLI reads the kit's own download the same way), so the 55 MB archive is fetched once for both. If the
kit cannot fetch Zig the failure says so and names the ways out: a network, that archive file, or `SPROUTD_ZIG`. `-q` leaves it out. The
size and the kit path are in `--verbose`.

A build here runs the kit on the Bun its generation was built with, 1.4.5 for every sproutd
release so far: the kit refuses a module compiled on another Bun (`abi: ... commonFunctions`),
because Bun 1.4.5 and 1.5.0 place Porffor's Intl runtime at different offsets. The CLI takes a
`bun` on PATH, or its own, when it is that version, and otherwise downloads that Bun once (about
30 MB, checked against its sha256) into the kit cache. `SPROUTBOAT_KIT_BUN=<path>` picks another
one; `--verbose` prints which (`kit Bun   1.4.5 (download: ...)`). The box always builds with the Bun
its installer pinned.

The text and the symbols are the same on a terminal and when the output is piped or
logged. The colour is not: it is on for a terminal only, and `NO_COLOR` turns it off
there too, so a piped line is the terminal line without escape codes. Failures, warnings and the lines that explain them go to stderr, the rest to stdout.
The exit codes do not depend on the flags: 0 when the new version serves, 1 when it
was rolled back or fails, 2 when the kit refused the module or the command line is wrong
(a compile on the box keeps the exit code sproutd gave: 1 or 2).

Other flags:

- `--dry-run` checks the box, the app folder, the owner and the required secrets.
  It builds and copies nothing, takes no lock and changes nothing on the box.
- `--force` takes over an app another tool owns (below).
- `--build box|local` picks where the build runs (above).
- `--kit <dir | version>` builds here with another kit than the box's version. A kit of
  another sproutd generation makes the daemon refuse the module. On an arm64 box a version
  means that release's arm64 kit, and a version before 2026.12.18 is refused; a kit
  directory must be one for the box's architecture.

`--host` cannot be combined with `--api-url`, `--profile`, `--account`, `--env`,
`--module`, `--sproutd`, `--generation`, `--prepare-out` or `--secrets-file`.

## Which commit is live

Every release records where it came from, in a `deploy` key that the deploy adds to the release's
`build.json` (sproutd reads the keys it knows and ignores this one; checked against 2026.12.14):

```json
"deploy": {
  "at": "2026-12-14T17:18:04.177Z",
  "commit": "38b1fc3",
  "sha": "38b1fc3bc2a7b5494c4d43c7343171f7ba5caee2",
  "dirty": false,
  "cli": "0.81.0",
  "sproutd": "2026.12.25",
  "abi": "<the kit's ABI digest>",
  "bundle": { "format": 1, "dir": ".sproutboat/bundle", "main": "worker.js", "wrangler": "wrangler.jsonc", "sha256": "<sha256 of worker.js>" }
}
```

The last four keys are described in "What a release keeps".

- `commit` and `sha` are the short and full sha of `HEAD` in the project's git repository. `dirty` is true
  when the project folder has uncommitted changes (tracked or untracked, `dist/` and `.sproutboat/sproutd-build/` left out, files outside
  the project folder not counted). Outside a git repository, or with no commit yet, the key holds only `at`.
- `at` is the time of the deploy on the machine that ran the CLI. On the box, the CLI has `sproutd build`
  write `build.json` and then adds the key to it; a local build adds it before the files are copied. If
  the box cannot add it (it uses the box's own Bun) the release is still made, without the key.

The status lines say it. The `copied` or `release` line ends with the commit, with `-dirty` after it when
the folder had changes (`b4c5d6e-dirty`). The line that says what serves ends with the commit and its age:

```
✓ live             20261214T104736Z · b4c5d6e · deployed now
↩ rolled back      serving 20261214T104720Z · a1b2c3d · deployed 12 min ago
✓ live             20261213T091500Z · a1b2c3d · deployed 3 h ago
```

That is `live` after a deploy (always `deployed now`), `rolled back` after a deploy the daemon undid, and
`live` or `restored` after `rollback --host`; for a release that is not new, the commit and time are read
from that release's `build.json` on the box. The age is `now` under a minute, then `12 min ago`, `3 h ago`,
`1 day ago`, `2 days ago`. A release made before this existed (or by another tool) has no `deploy` key and
prints only its id. `--verbose` adds the full sha (`commit    <sha>`, with a note when the folder had changes).

## What a release keeps

Each release keeps what it was compiled from, in a dot folder at its root:

```
releases/<time>/.sproutboat/bundle/
  worker.js          the bundle the kit compiled
  wrangler.jsonc     the wrangler file beside it, "main": "worker.js" (wrangler.json if that was the project's)
```

The folder is the staged project without its assets. The assets are in the release already, at
their path in the project, so a later compile of this release has everything it needs.

- sproutd does not serve a dot folder from an assets directory, and an `assets.directory` that is the
  project root or in `.sproutboat/` is refused before anything is built. A release with the folder is
  served as before: sproutd looks for `module.so` first and does not compile a folder that has one
  (checked with 2026.12.25).
- The files are owner-only (0600, folders 0700), as the rest of the release.
- `build.json` records, under `deploy`:
  - `cli`: the version of the CLI that deployed the release;
  - `sproutd` and `abi`: the version and ABI of the kit that compiled it (on the box, read from the
    kit of the box's install; if it cannot be read, the deploy prints `! build.json` and the two keys
    are missing);
  - `bundle`: `format` (1: one ES module from the CLI's bundler, with its Node shims), `dir`, `main`,
    `wrangler`, and the `sha256` of `worker.js`. The box checks the kept file against it before the
    release goes into place, as it checks `module.so`.
- An assets-only project has no bundle, so its record would have `"bundle": null`. Its `--host`
  build fails with the kit of sproutd 2026.12.25 (`the wrangler file has no main`), as it did before
  this change.
- Releases deployed with an earlier CLI have no folder and none of these keys. They roll back as before,
  and the last 5 releases are kept the same way; a removed release takes its folder with it.
- `sproutd` does not read the folder yet. It is there so that a later sproutd can compile the release
  again.

## Roll back

```sh
sproutboat rollback --host me@box              # the release before the live one
sproutboat rollback --host me@box --to 20261213T104500Z
sproutboat rollback --host me@box --list       # releases, oldest first, the live one marked
```

It relinks `current`, reloads and prints the same lines as a deploy (`✓ relinked`,
`✓ health check`, `✓ live`), with `--verbose` and `-q` working the same. If the daemon
rejects that release, `current` goes back to the one that served (`↩ restored`) and
the exit code is 1.

## What is on the box

```
~/.local/share/sproutd/apps/<name>/
  releases/<time>/     module.so, wrangler.jsonc, build.json, assets, .sproutboat/bundle/
  current              link to one release, switched by rename
  secrets.env          yours, mode 0600, outside the releases
  .owner               which tool manages the app
  .deploy.lock         held with flock for the length of one ssh session
```

A build on the box also uses `~/.local/share/sproutd/builds/` (next to the install, outside the
apps folder, which the daemon scans): `<name>/<time>/<name>/` holds the project while it
compiles, and `.build.lock` is the box-wide lock. Both are removed or empty when a deploy ends;
the folder is named after the app because sproutd's compile cache keys on that name, so an
unchanged project compiles in 0.02 s. A killed ssh session can leave the compile running
for a moment, still holding the lock, and a leftover `releases/<time>.tmp` that the
next deploy removes.

The CLI reads these paths from the service unit and the daemon's own status, and
passes the state directory explicitly, so a bare `sproutd status` on the box
looking in `./.wrangler/state/sproutd` does not matter.

## Build files in an assets folder (CLI 0.80.0 and earlier)

With `assets.directory` set to `dist`, a `deploy --host` that built on your machine wrote `module.so`,
`build.json`, `wrangler.jsonc`, `inputs` and `.module-cache.json` into `dist/`, and the box served the
first four as static files. If you deployed this way:

1. Upgrade sproutboat to 0.80.1.
2. Delete `module.so`, `build.json`, `wrangler.jsonc`, `inputs` and `.module-cache.json` from the assets
   folder (the CLI lists the ones present), and deploy again.
3. On a server deployed with `--host`, older releases still contain the files and a rollback serves
   them again. Delete the releases whose assets folder contains `module.so` from
   `<apps>/<app>/releases/` (`~/.local/share/sproutd/apps` after `sproutd service install`), keeping
   the current one.
4. If you deployed the same folder to the Sproutboat Cloud, deploy again from the cleaned folder.
5. If you kept anything sensitive in `vars`, change it.

## Two tools on one server

Each app records who deployed it in `.owner`: `cli`, or `alchemy:<stack>/<stage>/<id>`.
The CLI changes only apps it owns. A deploy or rollback to an app Alchemy owns stops:

```
shop on me@box was deployed by Alchemy (prod/api); use that, or --force to take it over
```

`--force` rewrites the marker and takes the app over. An app folder that has files
and no marker (a copy made by hand) is treated the same way. A new app, or a folder
that holds only your `secrets.env`, is the CLI's.

The CLI reads one layout of releases: `current` is a link to `releases/<id>`,
where `<id>` is the UTC time, such as `20261213T100000Z` (with `.1`, `.2` for
more in the same second). A folder where `current` is anything else, or where
there is no `current` and `releases/` holds only other names, was laid out by
hand or by another tool. A deploy or rollback stops and says what it found, with
or without `--force`, and changes nothing. Keep deploying it the way it was made,
use another `name`, or copy the release that serves to a folder named by time,
point `current` at the copy and run the deploy again with `--force`.

A deploy that stops before anything is live removes only what that run made.

## Secrets

A `--host` deploy never copies secrets: not `.dev.vars`, not `.env`, and there is
no `--secrets-file`. They live in `<apps>/<name>/secrets.env` on the box, so a code
deploy never drops them:

```sh
ssh me@box 'umask 077; cat >> ~/.local/share/sproutd/apps/shop/secrets.env' <<'EOF'
API_KEY=value
EOF
```

If the wrangler file lists `secrets.required`, the deploy checks that each name is
in `secrets.env` (names only, the CLI never prints a value) and stops with
`The following required secrets have not been set: ...` before building. As in
Wrangler, `--dry-run` only warns. A `sproutboat secret put --host` is not part of
this release.

## D1 migrations

```sh
sproutboat d1 migrations list DB --host me@box
sproutboat d1 migrations apply DB --host me@box
```

`DB` is the binding (or the `database_name`) of a `d1_databases` entry, as for `--local` and `--remote`. The command
reads the migration files from your project (`migrations_dir`, `migrations_pattern`, `migrations_table`, with Wrangler's
rules for which files run and in what order) and applies the pending ones to the app's database on the box, over the same
ssh connection as `deploy --host`. The app has to be deployed first. Applied files are recorded in the `d1_migrations` table
by name, as Wrangler does, so a project's history carries over between Cloudflare, `--local`, `--remote` and a sproutd box.

```
tasks → me@box (sproutd 2026.12.14)
✓ pending          2 migrations
    0002_add_priority.sql
    0003_tags.sql
✓ 0002_add_priority.sql applied
✓ 0003_tags.sql    applied
✓ migrated         2 migrations on tasks
```

What it does on the box:

- sproutd has no D1 endpoint, so the SQL runs in the install's own Bun against `<state>/data/<name>/d1/<BINDING>.sqlite`.
  A serve-only install (`--no-bun`) has no Bun and is refused, with the way out. The app is not stopped or reloaded:
  its worker keeps its connection, the database is in WAL mode and the migration waits up to 5 s for a write lock.
- Each file runs in one transaction together with its row in `d1_migrations`. The first file that fails is rolled back,
  the run stops, the files before it stay applied and the exit code is 1. A migration that holds the write lock for
  longer than the app's 5 s busy timeout makes the app's writes fail meanwhile, so split a long one.
- If the app has never used its database, the file is created (in WAL mode) by `apply`; `list` creates nothing.
- A database with backup capture on is refused: a write from outside the worker would be missing from the capture.
  Migrate through the app instead.
- A migration and a deploy of the same app take turns (they share `<apps>/<name>/.deploy.lock`).
- A sproutd that runs a user for each app (a root install) owns the data folders as that user, and this login cannot reach
  them. That is not supported; the command says so.

In a terminal `apply` asks first; with `--yes`, or when output is piped, it goes ahead (Wrangler does the same
in a non-interactive context). `--verbose` adds the database path, and `-q` prints only errors and the last line.
`--host` cannot be combined with `--local`, `--remote`, `--persist-to`, `--account`, `--api-url`, `--profile` or `--env`.

For a server on the machine you are on, `--sproutd-state <dir>` (the folder holding `data/`, `~/.local/share/sproutd/state`
for a service) does the same without ssh, in the plain output of `--local`.

## TLS and domains

sproutd serves plain HTTP and routes by the `Host` header: add the hostname to the
wrangler file's `routes`, and put a proxy that owns the certificate in front. Caddy
gets the certificate by itself:

```caddyfile
shop.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

```jsonc
{
  "name": "shop",
  "routes": ["shop.example.com"],
}
```

Caddy passes the original `Host` header to the daemon, so the route matches. Without
`routes` an app answers to `<name>.localhost` only, which is what the CLI's own
probe uses.

## Limits

- This is open mode: apps run as the box's user with no sandbox but their limits.
  Every app can read the other apps' data and secrets. Deploy code you trust, or
  give the server to one team.
- Every WebSocket closes on a deploy (close code 1012), and in-memory Durable Object
  state is lost. Durable Object storage is kept. A busy app swaps between requests,
  and no HTTP request is dropped.
- Upgrading sproutd itself (running the installer again) is a restart, not a swap.
- The release assets folder must sit inside the project: it is copied at the same
  relative path. A stock service refuses some apps with assets, and before
  sproutd 2026.12.18 every one (see "Static assets").
- Building on the box, in detail:
  - Wasm, text and data imports were not tried on the box. The bundle is made here and
    compiled there, so a bundle that sproutd refuses fails the deploy with the compile's
    exit code, and it does not fall back to a build here.
  - An ssh connection that drops during a compile is not retried. The compile may finish
    and hold the box's build lock for a moment, and the `releases/<time>.tmp` it leaves is
    removed by the next deploy. Run the deploy again. This was not tried live.
  - A very large app (Effect or Alchemy sized) may need 2.5 GiB or more for its compile,
    and the cap is at most 3 GiB. This is not measured. A box with 1 GB of memory builds
    here.
  - The probe cannot see a memory limit set on `app.slice`, where the compile runs (it
    reads the user's service cgroup and the ones above it). On such a box the compile is
    killed, and the deploy goes on with a build here (`killed (exit 143), probably out of
    memory`), or fails under `--build box`.
  - `sproutd build` prints no digest of the module it wrote. The CLI checks `module.so`
    before and after it copies the assets in, and before the rename, and `--verbose` prints
    the hash, but there is no comparison against a digest made at build time (a build here
    has one).
  - A release built on the box carries the wrangler file the kit wrote, with `main` on the
    bundle. The daemon reads `module.so` and the vars, not `main`.
- On Windows, OpenSSH has no connection sharing: each step opens its own
  connection, and the CLI works the same.
