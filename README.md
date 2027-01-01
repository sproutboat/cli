<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
  <img src="docs/logo-light.svg" alt="sproutboat" width="220" height="36">
</picture>

https://sproutboat.com

The CLI for [Sproutboat](https://github.com/sproutboat/sproutboat). Compiles a
`fetch` handler to a native binary and ships it to any Sproutboat control plane.

## Issues

Tracked centrally in [sproutboat/sproutboat](https://github.com/sproutboat/sproutboat/issues)
(label `area:cli`). Please file there.

## Overview

Wrangler-shaped, MIT licensed. `build` and `deploy` cross-compile your handler
to a static `linux-x86_64` binary with [Porffor](https://porffor.dev) and Zig —
no Docker, no root, nothing to run as a daemon.

Full reference: [sproutboat.com/docs](https://sproutboat.com/docs) (plain text
for agents: [sproutboat.com/llms.txt](https://sproutboat.com/llms.txt)).

## Using

The npm package installs a small Node launcher and the matching native
platform package, so `npm i -D sproutboat`, `npm i -g sproutboat` and `npx sproutboat` work
without Bun on `darwin` and `linux` for `arm64` and `x64`. The self-hosted
runtime exports remain in the root package for Bun-based platform integrations.
Nothing is needed on the machine that *runs* a sprout: that gets a static
binary.

The first build downloads the pinned Porffor source into
`~/.cache/sproutboat`, verifies its SHA-256, applies Sproutboat's compiler
patches there, and publishes the cache entry atomically. Installation itself
does not clone Porffor or invoke Git, Make, or a compiler. Warm-cache builds can
run offline.

Zig is not in the package. The first standalone build (or a build for `linux-x86_64` without a
C toolchain to link with) downloads the pinned Zig archive (about 55 MB, SHA-256 checked) into the
same cache, unpacks it there (about 455 MB) and prints `… first build      downloading the toolchain`
once; later builds use it. The sproutd compile kit that `deploy --host` builds with reads the same
archive from `~/.cache/sproutboat`, so Zig is fetched once for both. That kit is the release's
`sproutd-kit-<version>.tar.gz` for a Linux x86-64 server and `sproutd-kit-<version>-linux-arm64.tar.gz` for
an arm64 one (sproutd 2026.12.18 and later; `build --target sproutd --arch arm64`, or `deploy --host` to an arm64
box), and the two are cached apart. Offline, put the archive at
`~/.cache/sproutboat/zig-archive-0.16.0-<arch>-<os>.tar.xz`, or set `SPROUTBOAT_ZIG_URL` to a `file://`
URL or a mirror, or `SPROUTBOAT_ZIG` to a Zig 0.16.0 binary.

Install it in each project, as you would Wrangler. The CLI is the compiler, so
a project that pins its version builds the same way on every machine and in CI:

```sh
npm i -D sproutboat       # pnpm add -D sproutboat, bun add -d sproutboat, yarn add -D sproutboat
```

`sproutboat init` does this for you: it writes a `package.json` with
`sproutboat` in `devDependencies` and `dev`, `deploy` and `check` scripts.

```sh
npx sproutboat init hello  # or: pnpm dlx sproutboat init hello, bunx sproutboat init hello
cd hello
npm install
npm run dev                # runs it right here, no control plane needed
```

Want a starting point with more in it? `init` has four starters, each standard Workers TypeScript with a README,
tests and a current `worker-configuration.d.ts`, and each one runs unchanged on Cloudflare:

```sh
npx sproutboat init --list-templates
npx sproutboat init chat --template realtime-room   # Durable Object, hibernating WebSockets, presence
npx sproutboat init tasks --template api-d1         # JSON API on D1 with migrations and validation
npx sproutboat init site  --template site-api       # static site and its API routes in one Worker
npx sproutboat init nightly --template jobs         # cron enqueues, a queue consumer works, KV holds state
```

In a terminal `init` asks for the template, the directory, whether to install and whether to use git, the way
`npm create cloudflare` does; `-y` takes the defaults and `--no-install` / `--no-git` skip a step.

Happy with it? Log in once, then ship it:

```sh
npx sproutboat login       # one approval in the browser; add --api-url for a self-hosted box
npm run deploy             # or: npx sproutboat deploy
```

For quick commands outside a project, install it globally. A global install is
not pinned to anything, so keep it for `init`, `login` and `whoami`:

```sh
npm i -g sproutboat       # then: sproutboat init, sproutboat whoami, ...
```

`login` is one-time. It stores the key in the OS keychain by default (`Bun.secrets`, service
`sproutboat-cli`, one item per endpoint host and team, like `gh auth login`). The one metadata
file `logins.json` in the user config directory (mode 0600) keeps profile names, endpoints,
teams, roles, key ids, key names and dates, never a key. When no keychain is available (Linux
servers without a secret service, containers, some CI images) the key is written in plain text
into `logins.json` with a warning that says so and where the file is; `login --insecure-storage`
forces that on purpose. Logins saved by older CLIs in `credentials.json` and `profiles.json` are
moved on the first command that needs a login: each key is checked with the Cloud, refused keys
are dropped, and the old files are deleted without a backup. Each endpoint is checked on its own:
the keys of an endpoint that does not answer move too, marked as not checked yet (`whoami` and
`profile list` say so), and are checked the first time they are used. `logout` always works on
what it can: when the endpoint does not answer it removes the local login and says the key may
still work and where to delete it. `sproutboat --profile <name> logout` drops a profile for an
endpoint that is gone, one team per run. Once `logins.json` exists it is the
only store: this CLI never writes `credentials.json` or `profiles.json` and ignores them if an
older CLI writes them later. The warning is printed once, by the command that saves the
key, and never when the file was chosen on purpose; `whoami` does not repeat it.

`SPROUTBOAT_AUTH_USE_KEYRING` chooses where a key is saved, and is read again on every call:

- `false`: the plain file `logins.json`, no warning (the choice for a server or CI box).
- `true`: the OS keychain only. If none is available the command fails with a `next:` step and
  nothing is saved in the file.
- unset: the keychain, with the plain file and the warning as the fallback.

The variable wins over `login --insecure-storage` and `SPROUTBOAT_INSECURE_STORAGE=1` (both are
the same choice as `false`), and those win over the choice saved with a team. In CI, set
`SPROUTBOAT_API_TOKEN` instead of logging in; it is unaffected.

An older CLI (0.77.1 or earlier) does not see these logins: they live in `logins.json`, a name
no older CLI reads or writes, so it cannot overwrite them. If you must use an older CLI, log in
again with it. That creates its own separate login and key in its own `credentials.json` and
`profiles.json`. Keys from the older CLI are separate from the keys of this CLI, so log out in
each one to revoke its key.

The directory follows Wrangler: `SPROUTBOAT_CONFIG_DIR`
or `XDG_CONFIG_HOME` if set, else `~/Library/Preferences/sproutboat` on macOS and
`~/.config/sproutboat` elsewhere (the old macOS place is still read). `whoami` shows where each
key lives and `profile list` shows each profile's teams and store.

### Sproutboat Cloud

The default endpoint is `https://dash.sproutboat.com`, the Sproutboat Cloud.
`login` there is the device-code flow, like `gh auth login`:

```sh
sproutboat login           # prints a code and a link, opens the browser when it can
sproutboat whoami          # the team, the key and what it may do
sproutboat deploy          # uploads the app, waits for a host, prints the live URL
sproutboat logout          # deletes the key on the server, then the local copy
```

Open the link on any device where you are signed in, pick the team, check the
machine name and Approve. That mints an account API key named
`CLI on <hostname> (<4 chars>)` for that team, with your role capped at Developer (the hostname is cut
to 18 characters, so the whole name fits the Cloud limit of 32). It shows up under Settings, API keys,
with the date it was made, where you can revoke it. `--account <team>`
preselects the team on the approval page. `sproutboat profile team <slug>` saves
a default team for a profile, and a terminal command with several stored teams
asks once whether to save the team you pick.

- **Which target.** Like Wrangler, there is one target, chosen by your
  credentials: the endpoint you are logged in to (`--api-url`, then
  `SPROUTBOAT_API_URL`, then the saved active endpoint, then the default).
  The CLI asks the endpoint what it is (`GET /v1/config`) and works with a
  Sproutboat Cloud only: any other endpoint is refused, and a self-hosted
  Community server is no longer supported. There is no `--cloud` flag.
- **CI.** `SPROUTBOAT_API_TOKEN` (an account API key, like `CLOUDFLARE_API_TOKEN`)
  always wins over a stored login. `SPROUTBOAT_TOKEN` is the older name. With no
  terminal and no token, `deploy` fails and names `SPROUTBOAT_API_TOKEN`; in a
  terminal it starts the login itself.
- **Which team.** `account` in `sproutboat.settings.jsonc` (a legacy
  `sproutboat.jsonc` keeps its own `account`), else `--account`, else
  `SPROUTBOAT_ACCOUNT`, else your only stored team, else a prompt. Precedence is
  `--account`, the environment variable, then the file. A key from the environment belongs to one team, so a different
  `account` is an error.
- **Which addresses.** A deploy puts `<app>.<team>.sproutboat.app` among the
  app's routes, the way a Worker gets its `workers.dev` address. `workers_dev`
  in `sproutboat.jsonc` (or the file named with `--config`) is Wrangler's
  switch for it: `"workers_dev": false` makes a deploy take that name out and
  leave every other route as it is, and without the key the name is on (Wrangler
  defaults it to true when the config declares no `route` or `routes`, and this
  config has none). Every deploy, `--dry-run` and `--prepare-out` included,
  prints a `route` line saying whether the name is on or off and why. An app
  may have no route at all, as a Worker may (a cron-only app, or one reached
  only by a service binding); the deploy says it has no public address. Turning
  the name off in the dashboard does not stick: the next deploy puts it back
  unless the config says `workers_dev: false`. Wrangler's `preview_urls` has
  no counterpart, since a Cloud app has no version or preview URLs.
- **Build.** The Cloud builds your app. `deploy` bundles the project here, uploads
  that one file by its sha256 (it skips the upload when the Cloud already has
  it), asks the Cloud to build it and prints one status line per step:

  ```
  hello-app → acme
  ✓ bundled          src/index.ts · 1 KiB
  ✓ uploaded         index.js eedeb7a8050d · 1 KiB
  … building         queued, position 1
  ✓ built            4.1 s · peak memory 742 MB
  ✓ live             https://hello-app.acme.sproutboat.app · generation 1
  ```

  `--verbose` adds the route reasoning, compat note, hashes, bindings and the
  Cloud build log lines (`  | ...`); `-q` prints only errors and the last line.
  An identical build is answered from the Cloud's cache. Ctrl-C cancels the
  build. `--no-wait` returns once the build is accepted and prints
  `/v1/builds/<id>`. A queued build shows why it is held back (such as waiting for memory) and keeps
  waiting. A build that fails prints the reason and its peak memory, and exits 1; a source
  is limited to 8 MiB. `--module app.so` and `--sproutd` with `--generation`
  are operator paths for a prebuilt or locally compiled module; a team key is
  refused with "modules are built by the Cloud", and regular deploys never need
  them.
- **Result.** The last status line is `✓ live <url> · generation <n>`, and the
  app is served at `https://<app>.<team>.sproutboat.app`. The deploy waits until
  a host has applied the generation it printed. `--dry-run` prints the plan
  with `✓ dry run          nothing built or uploaded`, without uploading;
  `--no-wait` skips the wait.
- **Secrets.** As with Wrangler, secrets belong to the app and a deploy never
  wipes them. `sproutboat secrets put NAME` (value on stdin, or `--value`),
  `secrets list` and `secrets delete NAME` act on the deployed app at once; they
  need the `secret:write` and `secret:list` permissions and say so on a 403. An app
  that is not deployed yet has nowhere to keep them: deploy first, or pass
  `deploy --secrets-file <file>` (`.dev.vars` or `.env` syntax, or JSON `{"NAME": "value"}` as in Wrangler; `UPPER_SNAKE` names; an empty value is a value)
  on the first deploy; its values are merged into the app's secrets and nothing
  else is removed. A build deploy stores its spec in plaintext, so the secrets
  are never in it: once the build is ready they are set with one
  `PATCH /v1/apps/<app>/secrets`, and the deploy waits for that newer
  generation. On a first deploy the app is briefly live before its secrets
  land, and `--secrets-file` cannot be combined with `--no-wait`. A deploy never reads `.dev.vars` on its
  own: name the file. Production
  values do not belong in `.dev.vars`; keep a separate file.
- **Required secrets.** `secrets: { "required": ["API_KEY"] }` in a `wrangler.jsonc` (per
  environment: `env.<name>.secrets`, not inherited) is Wrangler's list of secrets the
  app cannot run without. Since an unset secret reads `undefined`, as on Cloudflare, code
  that does not check it can fail open; the list makes the platform check. `deploy` stops,
  before anything is built or uploaded, when a name is neither stored on the app nor in
  `--secrets-file` (an empty value counts, as in Wrangler), with Wrangler's message ("The following
  required secrets have not been set: ..."); a first deploy has no app to put a secret on, so
  it can only supply them with `--secrets-file`. `--dry-run` never fails on it (it warns), as in Wrangler. The Cloud enforces the same rule for a deploy
  that does not pass the CLI (a Git push, the API, the Alchemy provider), and refuses to delete
  a secret the live version requires (`secrets delete` shows the reason) until a deploy
  without it in the list is live. `dev` reads only those names from `.dev.vars`/`.env`
  (`secrets: {}` counts too; the process environment is read in the `.env` branch, and a non-empty value there beats the file's, as in Wrangler) and warns "Missing required secrets: ..."; `types` writes
  them as `string`. The legacy `sproutboat.jsonc` `secrets` list keeps its warning. Deploy
  with a Cloud that has the rule first (an older Cloud refuses the list by name).
- **Service bindings.** `services: [{ "binding": "PEER", "service": "quote-service" }]`
  binds to the Cloud app of that name in the same team. `deploy` looks the app
  up first and refuses, before uploading anything, when it is not deployed
  (deploy it first, with `sproutboat deploy` in its directory), when it is the
  app itself, or when `compatibility_date` is older than `2026-11-18`, the date
  from which the platform runtime serves service bindings between Cloud apps.
  Hosts need the matching sproutd support.
- **Every other binding.** `kv_namespaces`, `d1_databases`, `r2_buckets`, `queues`,
  `analytics_engine_datasets`, `durable_objects`, `ratelimiters`, the `secrets` names, the
  `assets` binding and `triggers.crons` go to the Cloud in the app record. On the Cloud each
  app's storage is private to it, so nothing is provisioned and no id is needed: the binding
  is the name (`DB` is the database `d1 execute --remote` addresses, `UPLOADS` the bucket
  `r2 object` addresses), and the record's resource id is that name in lowercase (a queue's
  is its queue name). An account-level `id` pinned in `sproutboat.jsonc` is ignored, with a
  warning. The worker consumes every queue it binds, so each queue becomes one queue
  consumer carrying its `max_batch_size`, `max_batch_timeout`, `max_retries` and
  `dead_letter_queue` (Cloudflare's defaults when unset). `deploy` refuses, before
  uploading anything, more than 16 crons, 16 queues or 64 bindings in all, a cron or name the
  Cloud would refuse, and a `durable_objects` class the entry module does not export.
  `deploy --dry-run` lists what would be sent. Storage itself is created by the host on first
  use and survives deploys.

A profile an older CLI stored for a self-hosted Community server stays in your
config; `sproutboat logout --api-url <url>` forgets it.

## Commands

The everyday loop:

| Command | What it does |
| --- | --- |
| `init [name] [--template <name>]` | Scaffold a project: the hello starter, or one of four TypeScript starters with tests (`--list-templates`) |
| `dev [--port <n>] [--ip <address>]` | Run it here against a real broker, rebuilding on save; `--ip 0.0.0.0` makes it reachable on your network |
| `deploy` | Build, provision bindings, upload, wait until the URL serves |
| `tail [filters]` | Live request events, console output and exceptions, like `wrangler tail` |
| `rollback <id>` | Re-activate a previous version (not on Cloud yet) |

Then `check`, `build`, `versions`, `delete`, `login` / `logout` / `whoami`, and
one command per storage product — `kv`, `d1`, `r2`, `queues`, `secrets`,
`domains`. The storage commands use Wrangler's spellings (`kv namespace create`, `kv key put <key> --binding X`,
`r2 bucket create`, `d1 create`, `queues create`); the names this CLI had before (`kv create`, `r2 create`,
`kv key put <namespace> <key>`, and `rename`) still work and are left out of the help.

On Sproutboat Cloud an app's storage is created by `deploy` from the bindings in its config, so the resource verbs
(`create`, `list`, `info`, `delete`), `kv export` and `kv key` / `kv bulk` with `--remote` answer that they are not
available on Cloud yet, and what works instead, without calling anything. Like Wrangler 4, `kv key`, `kv bulk`, `r2 object` and
`d1 execute` act on local dev storage unless `--remote`; `d1 migrations` and `r2 object --remote` work as before.
`d1 migrations list | apply` also take `--host user@box` (a sproutd server over ssh, see `docs/deploy-host.md`) and
`--sproutd-state <dir>` (a sproutd state folder on this machine).

`d1 export` writes a SQL dump of a local dev database. Use `--persist-to <dir>` for a different dev storage
folder. A successful export replaces the output file, which can contain sensitive data. The dump includes
ordinary tables, indexes, views and triggers. For a database with virtual tables, select an ordinary table
with `--table`. A single-table dump includes its indexes and triggers, so include any dependencies when restoring.

```sh
sproutboat d1 export DB --output backup.sql
sproutboat d1 export DB --table users --no-data --output schema.sql
sproutboat d1 export DB --table users --no-schema --output rows.sql --json
sproutboat d1 execute DB --persist-to restored --file backup.sql
```

Run `sproutboat` with no arguments for the grouped list.

### Live tail

`sproutboat tail` streams one app's events as they happen. Each request prints
its time, method, URL, status, outcome and CPU and wall milliseconds; the app's
`console.*` output and uncaught exceptions print as their own lines.

```sh
sproutboat tail                                  # pretty, colored
sproutboat tail --status 5xx --search checkout   # server-side filters
sproutboat tail --format json | jq 'select(.outcome != "ok")'
sproutboat tail --recent                         # the last 100 request records (the old behaviour)
sproutboat tail --sprout                         # the sprout's raw stdout/stderr
```

| Flag | Meaning |
| --- | --- |
| `--format pretty\|json` | Colored lines (default), or one JSON event per line |
| `--status` | `ok` (below 400), `error` (5xx or a platform failure), a code like `404`, or a class like `5xx`; repeat or comma-separate |
| `--method` | `GET,POST`; repeat or comma-separate. Console-only events have no method, so this hides them |
| `--sampling-rate` | Keep this fraction of events, 0 to 1 |
| `--search` | Case-insensitive substring over the URL, console messages and exception text |
| `--outcome` | `ok`, `exception`, `exceededWallTime`, `canceled`, `unavailable`, `noRoute`, `proxyError`, ... |

Things to know:

- **Console lines are not tied to a request.** Concurrent requests share one
  process and the runtime does not tag a line with a request id, so console
  output is printed on its own, flush left, and never indented under a request.
  Lines carry the time the control plane saw them (about one second of
  resolution). The runtime sends `console.log`, `warn` and `error` to the same
  stream without a level, so they all show as `log`; uncaught exceptions are
  recognised and shown as errors with their stack.
- The server caps the stream at ten minutes and the CLI reconnects; events in
  the gap are not replayed. It also caps events per second and reports the
  count it dropped on stderr, which keeps stdout clean for `--format json`.
- Needs a control plane with `GET /api/projects/<name>/tail` (Sproutboat
  platform after v0.12.0). Against an older one, use `--recent`.
- Ctrl-C stops the stream and exits 0.
[`SURFACE.md`](SURFACE.md) is the generated inventory: every command, every
argument, every env var, kept honest by a drift test.

### Toolchain diagnostics

`sproutboat toolchain doctor` reports the selected Porffor, Zig, SQLite, and
BearSSL inputs, cache locations, active overrides, and host compiler
prerequisites. It never downloads a toolchain or starts a compiler. Use
`sproutboat toolchain doctor --json` for CI or support tooling.

### KV and R2 data

Manage one namespace by a `kv_namespaces` binding of the project (`--binding`) or by an id that binding pins in
`sproutboat.jsonc` (`--namespace-id`; Cloudflare ids in a Wrangler file are ignored, so use `--binding` there). As in
Wrangler 4, `kv key`, `kv bulk` and `r2 object get | put | delete` act on **local** dev storage by default: the same
files `sproutboat dev` uses in `.sproutboat/dev` (or the directory of `--persist-to <dir>`), so what you write is what
the dev server reads, and nothing is sent anywhere. `--local` is accepted and says the same; `--remote` addresses a
deployed store, which for KV keys on Sproutboat Cloud says it is not available yet. `--preview` is refused with a reason.
`kv export` has no local form, and on Sproutboat Cloud says it is not available yet.

These commands print exactly what Wrangler 4.170.0 prints: the same lines on the same stream (everything on stdout, errors
on stderr), the same JSON, the same exit codes (1 for a bad argument too) and the same flags, so a script written for
Wrangler reads them unchanged. `kv key get` writes the value's raw bytes (`--text` decodes it and adds a newline) and
prints `Value not found` for a missing key; `kv key list` prints every key as `{ "name", "expiration"?, "metadata"? }`;
`kv key put` takes a value or `--path <file>`, `--ttl`, `--expiration` and `--metadata`; `kv bulk get` prints an
object keyed by key; a `kv bulk delete` without `-f` / `--force` asks in a terminal and otherwise goes ahead, as
Wrangler's does. `d1 execute` prints JSON with `--json` (and only JSON, an error too, as `{ "error": { "text" } }`) and
a table in a terminal. What is left out is Wrangler's own chrome: its `wrangler <version>` banner, the `✘ [ERROR]`
frame and the help dump after a usage error. `test/wrangler-golden/` holds what Wrangler printed for each case, and
`src/wrangler-golden.test.ts` compares.

```sh
sproutboat kv key list --binding REGISTRATIONS --prefix email:
sproutboat kv key get email:person@example.com --binding REGISTRATIONS --text
sproutboat kv key put email:person@example.com joined --binding REGISTRATIONS
sproutboat kv key delete email:person@example.com --binding REGISTRATIONS
sproutboat r2 object put UPLOADS/logo.png --file logo.png  # local; --remote for the Cloud's bucket
sproutboat d1 execute DB --command "SELECT count(*) AS n FROM users" --json
```

The spelling that takes the namespace's account-level name first still works:
`sproutboat kv key get registrations email:person@example.com --text`.

Bulk put uses the version 1 text-value format:

```json
[
  { "key": "email:person@example.com", "value": "joined" }
]
```

`kv bulk get` and `kv bulk delete` accept a JSON array of key strings (or of `{ "name" }` objects, what `kv key list`
prints). `kv bulk put` accepts the entry array above, with `expiration`, `expiration_ttl`, `metadata` and `base64`.

## Config

The project file is the one Cloudflare uses: `wrangler.jsonc`, `wrangler.json` or `wrangler.toml`, read as written
(`name`, `main`, `compatibility_date`, `vars`, `kv_namespaces`, `d1_databases`, `r2_buckets`, `durable_objects` and
`migrations`, `queues`, `triggers.crons`, `services`, `assets`, `ratelimits`, `env.<name>`). The first of
`wrangler.json`, `wrangler.jsonc`, `wrangler.toml`, then the legacy `sproutboat.jsonc`, in the directory or the nearest
parent, is the project. `--env` or `CLOUDFLARE_ENV` selects `env.<name>` (the app is then named `<name>-<env>`). A Cloudflare
product Sproutboat does not run (Workers AI, Hyperdrive, Vectorize, Containers, …) loads with one warning that says what will
be missing; fields that mean nothing here (`observability`, `upload_source_maps`, …) are silent. Cloudflare ids on KV, D1 and R2
bindings are ignored: every app's storage is its own, named after the binding.

What is Sproutboat's own goes in `sproutboat.settings.jsonc` beside the file, so the Wrangler file stays stock: `account` (the
team), `name` (the app name, when the Wrangler name is not a valid one: the Cloud takes 3 to 51 characters of `a-z`, `0-9` and `-`), `limits`
(`memory_mb`, `wall_ms`, `storage_mb`; `cpu_ms` is Wrangler's own `limits.cpu_ms`) and an optional `env.<name>` block.
`SPROUTBOAT_LIMITS_MEMORY_MB`, `SPROUTBOAT_LIMITS_WALL_MS` and `SPROUTBOAT_LIMITS_STORAGE_MB` override the file.

`compatibility_date` in a Wrangler file is Cloudflare's: an older (or missing) date runs as 2026-11-22, so handlers always get `(request, env, ctx)` and bindings behave like Workers, and a later date is kept. `deploy` and `check` print the date the build uses. Only the legacy `sproutboat.jsonc` keeps Sproutboat's own dates.

A build tool that generates the config (the Cloudflare Vite plugin writes `.wrangler/deploy/config.json`) is followed: `check` and `deploy` read the generated `wrangler.json` from your build output, so run your build first.

The legacy file, `sproutboat.jsonc` (below), still works and prints a deprecation note.

### Legacy `sproutboat.jsonc`

The entry point plus Cloudflare-shaped `env.*` bindings.

```jsonc
{
  "name": "app",
  "main": "src/index.js",
  "compatibility_date": "2026-08-26",

  "vars": { "SITE": "hi" },
  "secrets": ["API_KEY"],
  "kv_namespaces": ["CACHE"],                 // bare name, or { "binding": "CACHE", "id": "kv_..." }
  "d1_databases": ["DB"],
  "r2_buckets": ["UPLOADS"],
  "queues": ["JOBS"],                         // or { "binding": "JOBS", "queue": "jobs", "max_retries": 3, "dead_letter_queue": "failed" }
  "analytics_engine_datasets": ["METRICS"],   // bare name only, no id
  "durable_objects": { "COUNTER": "Counter" },
  "ratelimiters": [{ "binding": "API", "limit": 100, "period": 60 }], // env.API.limit({ key })
  "triggers": { "crons": ["*/5 * * * *"] },
  "assets": { "directory": "public", "binding": "ASSETS", "run_sprout_first": ["/api/*"] }
}
```

A bare `"CACHE"` binding is auto-provisioned on `deploy`: the CLI creates an
account-level resource and writes its id back into `sproutboat.jsonc`, so the
store survives redeploys. `--no-provision` keeps it a throwaway per-deploy
store instead.

The handler is `export default { fetch(request) }`. It may import from other
files in the project and from its own `node_modules`, and may also export
`scheduled(event)` / `queue(batch)` handlers and Durable Object classes. `env`
is a global, not a parameter. Binding calls are synchronous until the compatibility
date that makes each one return a Promise, as on Workers (D1 from 2026-10-24, KV from
2026-10-25, R2 from 2026-10-26); `await` works at every date, so always await them.
[`examples/`](examples) has one small example per binding.

For objects larger than one request, use resumable R2 multipart uploads. The
[large-object guide](docs/r2-large-objects.md) covers part sizing, browser
chunking, resume state, cleanup, and the remaining download limitation.

`sproutboat dev` runs against a real local broker, so bindings behave like
production without a deploy — except `secrets`, which live only in the control
plane. Put values in a `.dev.vars` file next to `sproutboat.jsonc`
(`API_KEY=whatever`, one per line, gitignored), or use the `.env` files or
`sproutboat dev --env-file <file>`, as in Wrangler (`.dev.vars` or `.env`, never
both), and `env.API_KEY` resolves under `dev` only. A declared secret with no
value is a warning. The rules, the dotenv syntax, and `sproutboat run` for
launching a standalone binary (which fails on a missing declared secret) are in
[docs/standalone.md](docs/standalone.md#launching-with-sproutboat-run).

## Requirements

[Bun](https://bun.sh) 1.4+. The CLI fetches Zig automatically on first use and
ships a prebuilt uWebSockets, so it compiles nothing else from source. On
Windows, build from WSL.

## Limits

The limits of Sproutboat Cloud, the runtime's size limits and the capability profile that `sproutboat check`
reports are on the docs' [Limits](https://sproutboat.com/docs/platform/limits) page.

## Bugs

File issues at
[sproutboat/sproutboat/issues](https://github.com/sproutboat/sproutboat/issues).

## Contributing

PRs welcome. [`MIGRATION.md`](MIGRATION.md) maps this repo back to the
monorepo it was extracted from.
