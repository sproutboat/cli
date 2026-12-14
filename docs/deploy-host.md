# Deploying to your own server

`sproutboat deploy --host user@box` builds the app on your machine and puts it on
one Linux server that runs [sproutd](https://github.com/sproutboat/sproutd). It
uses your own `ssh` (your config, keys and jump hosts), stores nothing, and never
needs root. `sproutboat rollback --host user@box` goes back to the release before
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
survive a logout and start at boot. To upgrade the box later, run both lines again. The box needs a Linux x86-64 system with
glibc and systemd, a POSIX login shell, and `curl`, `tar`, `sha256sum` and `flock`
(util-linux), which a stock server has. There is no ARM release yet: an ARM box is
refused before anything is built or copied.

## Deploy

```sh
sproutboat deploy --host me@box
```

In this order:

- It connects once and checks the box: Linux x86-64, the service is installed and
  answers, it can reload one app, and which sproutd version runs.
- It reads who owns the app (`.owner`) and takes the app's lock.
- It builds with the sproutd kit of the box's version (`--kit <dir | version>`
  picks another), the same build as `sproutboat build --target sproutd`.
- It copies `releases/<time>/` (`module.so`, your wrangler file, `build.json`, and
  the assets folder) to the app's folder over a tar stream, checks the module's
  sha256 on the box, and renames the release into place.
- It switches the `current` link by rename and asks the daemon to reload that one
  app (`POST /reload/<name>` on the operator API).
- It waits for the verdict. A new version that passes ends with `✓ live`. One that
  fails prints `✗ health check` and `↩ rolled back`, and exits 1 with `current`
  linked to the release that serves again.
- It keeps the last 5 releases.

The daemon judges a new version by its first requests and rolls it back by itself
when 3 of the first 5 fail. A quiet app gets no requests, so the CLI sends up to 5
itself, to the app's first route host (or `<name>.localhost`) at `--probe-path`
(default `/`). `--no-wait` skips the requests and the wait. The first deploy of an
app has no earlier version to go back to: if its requests fail, the CLI says so and
exits 1 but leaves the release linked.

## What it prints

One status line per step: a symbol, the step and a value. A deploy that works:

```
hello → me@box (sproutd 2026.12.22)
✓ built            7.6 s
✓ copied           20261214T104736Z
✓ health check     5/5 requests ok
✓ live             20261214T104736Z
```

A deploy that the daemon rolls back:

```
hello → me@box (sproutd 2026.12.22)
✓ built            7.6 s
✓ copied           20261214T104736Z
✗ health check     3/3 requests failed
↩ rolled back      serving 20261214T104720Z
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

`health check` counts the CLI's own requests (up to 5), and the daemon's judgment
shows up in the same line: `3/3 requests failed` means the daemon rolled the
version back after 3 failures. `unchanged` replaces `live` when the box already
serves the same module.

Two flags change how much is printed:

- `--verbose` (no short flag) adds the detail: the box and its system, the app and its
  releases, the build report (the kit path, the folder and files, the module's size
  and sha256, and the note that the first compile downloads about 455 MB of Zig),
  the files copied, the probe's address, and what the daemon said in its own words.
- `-q` (`--quiet`) prints only errors and the last line: `✓ live`, or the `✗`
  and `↩` lines when it failed.

`--verbose` and `-q` cannot be combined. `-v` is `--version` on every command, as in
npm, bun and wrangler, so `deploy --host me@box -v` prints the version and deploys nothing.

The first build with a kit version downloads its toolchain (about 455 MB of Zig), which
takes minutes. Then one more line says so, so the wait does not look stuck:

```
hello → me@box (sproutd 2026.12.22)
… first build      downloading the toolchain
✓ built            104.2 s
```

It prints only when a download happens (the kit itself, or its Zig, is not in the cache
yet, and `SPROUTD_ZIG` is not set), and `-q` leaves it out. The size and the kit
path are in `--verbose`.

The text and the symbols are the same on a terminal and when the output is piped or
logged. The colour is not: it is on for a terminal only, and `NO_COLOR` turns it off
there too, so a piped line is the terminal line without escape codes. Failures, warnings and the lines that explain them go to stderr, the rest to stdout.
The exit codes do not depend on the flags: 0 when the new version serves, 1 when it
was rolled back or fails, 2 when the build was refused or the command line is wrong.

Other flags:

- `--dry-run` checks the box, the owner and the required secrets, and builds and
  copies nothing.
- `--force` takes over an app another tool owns (below).
- `--kit <dir | version>` builds with another kit than the box's version. A kit of
  another sproutd generation makes the daemon refuse the module.

`--host` cannot be combined with `--api-url`, `--profile`, `--account`, `--env`,
`--module`, `--sproutd`, `--generation`, `--prepare-out` or `--secrets-file`.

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
  releases/<time>/     module.so, wrangler.jsonc, build.json, assets
  current              link to one release, switched by rename
  secrets.env          yours, mode 0600, outside the releases
  .owner               which tool manages the app
  .deploy.lock         held with flock for the length of one ssh session
```

The CLI reads these paths from the service unit and the daemon's own status, and
passes the state directory explicitly, so a bare `sproutd status` on the box
looking in `./.wrangler/state/sproutd` does not matter.

## Two tools on one server

Each app records who deployed it in `.owner`: `cli`, or `alchemy:<stack>/<stage>/<id>`.
The CLI changes only apps it owns. A deploy or rollback to an app Alchemy owns stops:

```
shop on me@box was deployed by Alchemy (prod/api); use that, or --force to take it over
```

`--force` rewrites the marker and takes the app over. An app folder that has files
and no marker (a copy made by hand) is treated the same way. A new app, or a folder
that holds only your `secrets.env`, is the CLI's.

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
  relative path.
- On Windows, OpenSSH has no connection sharing: each step opens its own
  connection, and the CLI works the same.
