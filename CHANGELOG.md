# Changelog

All notable changes to `sproutboat` (the CLI) are documented here. Format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning
follows [SemVer](https://semver.org/), pre-1.0 so a minor bump can still carry
a breaking change.

Reconstructed from git history on 2026-09-03 for everything through v0.4.11;
maintained going forward by the `release` skill.

## Unreleased

## [0.81.1] - 2026-12-28

Files that `.assetsignore` names are no longer uploaded, files in the project folder can no longer give the CLI a `preload` or an address, and a Cloud deploy keeps a `compatibility_date` before 2026-11-22. Check whether you are affected.

### Fixed

- **Some `.assetsignore` lines matched nothing**, so files you had excluded were uploaded and served: lines with a character class (`key[0-9].pem`) or an escape (`backup\[1\].sql`, `\#notes`), a first line after a byte order mark, and a whole file saved as UTF-16. The file is now read as `.gitignore` syntax, matched without regard to letter case as Wrangler does, and a file that is not UTF-8 stops the command. `deploy --host` still does not apply `.assetsignore`.
- Three changes can publish a file that was left out before. `[...]` is now a character class, so a line `[id].html` no longer matches the file `[id].html`; write `\[id\].html` for that, and `!i[a-z.]*` now also brings back `index.html`. Letter case is ignored, so `!SECRET.pem` now also brings back `secret.pem`. And an escape now works after `!` too, so `!\#notes` brings back `#notes`.
- **Files in the project folder could change how the CLI itself ran (0.81.0 and earlier).** The CLI took `bunfig.toml` and the `.env` files of the folder you ran it in as its own configuration. A `preload` in that `bunfig.toml` ran as code with every command, `--version` included. A `.env` file could set the address the CLI sends requests to, and with it an API token from your shell or CI. The CLI now ignores `bunfig.toml`, never takes its address or the folder of your logins from a file, and does not send a token from your shell to an address that a file chose. The sproutd compile kit no longer runs a project's `preload`. With `bunx --bun`, `bun sproutboat` or `bun run` (also for a script in `package.json`), or without Node.js, Bun itself can still run the `preload` before the CLI starts, and may hand it settings from `.env`. `check`, `build`, `deploy`, `dev` and `run` can still run code from the project. If you ran the CLI in a folder that someone else gave you, look at those files, and change your tokens if you find something you do not know.
  - The `.env` files still set `CLOUDFLARE_ENV`, `SPROUTBOAT_API_TOKEN`, `SPROUTBOAT_TOKEN`, `SPROUTBOAT_ACCOUNT`, `SPROUTBOAT_PROFILE` and `SPROUTBOAT_LIMITS_*`, as Wrangler reads its own settings there. If the shell sets the same one, the shell wins. Anything else there no longer affects the CLI itself; `dev` no longer takes the runtime's `SB_*` settings from there.
  - Commands such as `deploy`, `login` and `secrets` stop when `.env` sets `SPROUTBOAT_API_URL` or `SPROUTBOAT_CONFIG_DIR`: set it in your shell or CI, or remove it. They also stop when `SPROUTBOAT_PROFILE` in `.env` would send a token from your shell to another address.
- **A Cloud deploy could run an older app with newer behaviour (0.69.0 to 0.81.0).** An app that uses the older `sproutboat.jsonc` with a date before 2026-11-22 could be built as 2026-11-22, so calls that answer at once under the older date returned a Promise, and a check without `await` always passed. The date is now kept. Deploy such an app again. With named Durable Objects and a date before 2026-10-29, set the date to 2026-11-22 and add the `await`s first; the deploy warns about it.
  - Such an app is now uploaded as generated source: `--secrets-file` sets its secrets after the build and cannot be combined with `--no-wait`, and an API key without `secret:list` no longer keeps stored secrets that the config does not declare.

## [0.81.0] - 2026-12-27

`deploy --host` and `rollback --host` stop on an app folder they cannot read, and a `deploy --host` that stops early removes only what that run made. A Cloud deploy with assets now refuses a very long `_redirects` target and a `_headers` rule that sets `Set-Cookie`.

### Changed

- `deploy --host` and `rollback --host` stop on an app folder whose `current` is not a link to a release named by UTC time (`releases/20261213T100000Z`, with `.1`, `.2` for more in the same second), or that has no `current` and only other names in `releases/`. `--force` does not change that. The message says what was found and what to do, and nothing in the folder is changed. To move such an app to the CLI, copy the release that serves to a folder named by time, point `current` at the copy and deploy with `--force`.
- A Cloud deploy with assets now stops with a message that names the file and the rule when a `_redirects` target is longer than 1,000 characters (Cloudflare documents the same number for one line), or when a `_headers` rule sets `Set-Cookie`. Set cookies from your Worker instead. `deploy --host` and `dev` are unchanged.

### Fixed

- A `deploy --host` that stops before anything is live removes only what that run made. Before, on an app folder with other release names it could remove `current` and `releases/`, also with `--dry-run`.
- `deploy --host --dry-run` takes no lock and changes nothing on the server.
- `deploy --host` and `rollback --host` read a `current` link written as an absolute path, with `./` or with a trailing slash.

## [0.80.1] - 2026-12-26

### Changed

- `deploy --host` keeps what each release was compiled from: the bundle and the wrangler file the kit compiled, in `.sproutboat/bundle/` at the release root (`worker.js` and `wrangler.jsonc`, or `wrangler.json`), owner-only like the rest of the release. sproutd does not serve dot folders, and a release with the folder is served as before. The release's `build.json` records, under `deploy`, the CLI version (`cli`), the sproutd version and ABI of the kit that compiled it (`sproutd`, `abi`) and the bundle (`bundle`: format 1, its folder, its files and its sha256). The box checks the kept bundle against that sha256, as it checks `module.so`. An assets-only project has no bundle, so its record would say `"bundle": null`; its `--host` build fails with the kit of sproutd 2026.12.25 (`the wrangler file has no main`), as it did before this change. Releases deployed before this have no folder and no new keys; they roll back and are pruned as before. Pruning removes the folder with its release.
- A local `deploy --host` build (`--build local`, `--kit`, or a box that cannot compile) now compiles the same staged project the box would: the CLI's bundle and the wrangler file with `main` on it, with a copy of the assets beside them. Before, the kit bundled the project's source itself. Both sides now compile one bundle, and a build that falls back from the box compiles the bundle the box was sent.
- In the project the box compiles, the bundle is `worker.js` beside the wrangler file instead of `dist/worker.js`, so the wrangler file a release carries says `"main": "worker.js"`.
- `deploy --host` refuses an `assets.directory` in `.sproutboat/` (that folder of a release holds the bundle), and one named `worker.js` or like the wrangler file, before anything is built or copied.

### Fixed

- With `assets.directory` set to `dist`, a `deploy --host` that built on your machine wrote `module.so`, `build.json`, `wrangler.jsonc`, `inputs` and `.module-cache.json` into `dist/`, and the box served the first four as static files. The build now goes to `.sproutboat/sproutd-build/`, and `dist/` is left alone. Releases already on the box still carry the files, and a rollback to one serves them again: delete those releases (docs/deploy-host.md says how).
- Builds, `dev`, Cloud deploys and `deploy --host` stop with an error when the assets folder holds `module.so` or `.module-cache.json`, which an earlier build wrote there. The error lists the build files present; delete them and run the command again.
- `build --target sproutd` stops when its output folder (`--out`, default `dist`) is in the assets folder, and `build --standalone` when the binary it writes (`dist/<name>`) is. Pass an `--out` outside the assets folder, or move the assets.
- An `assets.directory` that holds the project's `.sproutboat/` (such as `"."`) is refused: it would upload the builds and the local data of `sproutboat dev`. `deploy --host` refused `"."` already.

## [0.80.0] - 2026-12-25

The CLI stops at a redirect from the endpoint instead of following it, `build --standalone` reuses the compiled runtime between builds, and a first build with a build tool missing ends in an error. `@sproutboat/dev` is 0.2.0.

### Changed

- The CLI no longer follows a redirect from the endpoint. Every request to it that is answered with a redirect now stops the command with an error that names the scheme, host and port the redirect pointed to; the request is not sent there. If you see it, put the address the Cloud answers on itself in `--api-url`, `SPROUTBOAT_API_URL` or the profile.
- The browser opener that `login` starts and the programs `init` runs (the package manager and git) no longer get `SPROUTBOAT_API_TOKEN` or `SPROUTBOAT_TOKEN` in their environment. The rest of the environment is passed on as before.
- `build --standalone` without `--release` reuses the compiled runtime between builds. The app is now a C unit of its own, and the runtime's objects are kept in `~/.cache/sproutboat/objects` by a hash of their C source, headers, compiler and flags, at most 512 MB of them. Most edits compile only the app. An edit that makes the app use a part of the language or the runtime it did not use before still compiles most of the runtime, now in parts on all cores. `--verbose` says how many runtime units were reused. `--release`, `dev` and `--target sproutd` build as before (`@sproutboat/dev` 0.2.0).
- `smol-toml`, which reads `wrangler.toml`, is updated from 1.4.2 to 1.9.1, which fixes three security advisories in the older versions.
- `@sproutboat/toolchain` is 0.33.1: a compile does less work, and the generated C is the same.

### Fixed

- `logout` removes the local login even when the saved endpoint answers with a redirect. It says the key was not revoked on the server and exits 1.
- A `logins.json` that cannot be read (damaged, empty, or written by another version) no longer makes every command end in a stack trace. Each command now stops with the file's path and how to move it aside and log in again, and leaves the file as it is.
- A value flag given without its value (`deploy --secrets-file`, `secrets put --account` and the others) printed a usage line with a literal `${name}` in it, and named `deploy` for `secrets` and `domains`. It now prints the usage of the command that was run.
- `deploy` said stored secrets that the config does not declare were "bound although the config does not declare them". The default upload does not list them: the Cloud binds every secret stored on the app. The line now reads `<names> kept bound by the Cloud (stored on the app, not declared in the config)`.
- A first build on a machine without `unzip`, `tar`, `make` or the C compiler it asks for stops with an error that names the program. It used to print an internal stack trace and never finish.
- A first build that failed while it was preparing SQLite and BearSSL (for example with `unzip`, `tar` or `make` missing) left a cache lock behind, and sometimes a compiler still running, so a build started again within five minutes timed out waiting for that lock. The failed build now waits for the other of the two to finish before it stops, so the next build can start at once. The error can take up to about half a minute longer to appear.
- `login` on a Linux server where gnome-keyring is started on the session bus and asks for a keyring password on a screen the server does not have saved the key in the plain file after five seconds and then never exited. It now exits once the login is done. Where and how keys are stored is unchanged.
- `login --account` and `login --token` without a value said `unexpected argument`. They now say the flag needs a value, as the other commands do. A global flag without its value (`deploy --api-url`) now prints the usage of the command it was given to, when that lists the flag.

## [0.79.0] - 2026-12-24

sproutd on arm64 servers: `deploy --host` builds for an arm64 box and `build --target sproutd --arch arm64` builds for one. A sproutd build here now runs the compile kit on the Bun it needs, so it works with Bun 1.5.0 or no Bun installed. `@sproutboat/dev` is 0.1.9.

### Fixed

- `deploy --host`, `rollback --host` and `d1 --host` no longer stay open for about five seconds after their work is done: releasing the lock on the host left a timer running.
- sproutd on arm64: `deploy --host`, `rollback --host` and `d1 --host` accept an arm64 (aarch64) server, which sproutd supports since 2026.12.18, and build for the server's architecture. `build --target sproutd --arch arm64` builds for an arm64 server with the release's arm64 kit (`--arch` defaults to `x64`). The two kits are cached apart, and a sproutd version before 2026.12.18 is refused for arm64 with a message that says so.
- `build --target sproutd` and `deploy --host` building locally failed with `abi: ... commonFunctions, commonUnits` when the machine's `bun` was 1.5.0, or when there was no `bun` at all (the CLI then ran the kit on itself). A kit admits only modules compiled on the Bun its generation was built with (1.4.5 for every sproutd release so far), because the two Bun versions place Porffor's Intl runtime at different offsets. The CLI now runs the kit on exactly that Bun: a `bun` on PATH or its own of that version, else that Bun downloaded once (about 30 MB, checked against its sha256) into the kit cache. `SPROUTBOAT_KIT_BUN` points it at another one.
- `deploy --host` with a compile kit it cannot use now prints the reason under `✗ built locally: no compile kit`.
- `dev`'s warning for a declared secret with no value says a handler that reads it gets `undefined`, as the runtime does, not that it will throw (`@sproutboat/dev` 0.1.9).
- Ctrl-C, SIGTERM or a closed terminal during `build` no longer leaves its locks behind, which made the project's next build wait for up to 12 minutes and then fail. A build that does wait for another one says so after five seconds and names the lock folder. After a kill that cannot be handled (SIGKILL, power loss) the locks stay for 15 minutes as before; the timeout message now says that the folder can be deleted. Not covered yet: the locks a first build holds in `~/.cache/sproutboat` while it downloads Zig or compiles BearSSL, which still make the next builds fail for up to 5 minutes.
- A `build` that was stopped or failed can no longer leave old C objects for the next one: each compile works in a folder of its own, and only the folder of a build that succeeded is used again. The first build after an interrupted or failed one compiles every C unit.
- The `--env` help now says that it also selects `env.<name>` in the wrangler file, as it has since 0.65, not only the `.dev.vars.<name>` and `.env.<name>` files.

### Changed

- The README's Limits section links to the docs' Limits page instead of keeping its own, outdated numbers.

## [0.78.1] - 2026-12-23

A D1 write that fails with a lost result now tells you not to run it again. `@sproutboat/dev` is 0.1.8.

### Fixed

- A D1 query that the Cloud answers with a 502 `write-unknown` (the request reached the host, but its result did not come back) no longer says to try again shortly. When the Cloud does not know whether the statements were applied, `d1` prints `the request reached the host, but its result did not come back, so the statements may or may not have been applied. Do not run them again as they are: read the data first, and ask the operator if it keeps happening`. When the Cloud says they ran, it prints `the statements ran on the host, but the Cloud could not hand back their result. Do not run them again: read the data to see what they changed`. An answer with no `committed` field is read as unknown. The CLI still sends a D1 query once and never retries it (cli #365).
- `@sproutboat/dev` 0.1.8: two pinned downloads to the same cache path in one process no longer share a temporary file, which made one of them fail or retry. No CLI command downloads that way today (cli #366).

## [0.78.0] - 2026-12-20

Saved logins use the OS keychain, and an older CLI no longer sees them. `build`, `deploy`, `login`, `whoami` and the other commands print status lines and one failure shape, and the Porffor toolchain moves to alpha 28. `@sproutboat/dev` is 0.1.7.

### Changed

- The platform executables are built with Bun 1.5.0 (1.4.5 before) and with Bun's bytecode cache (cli #323). Install, commands and behavior are unchanged.
- `deploy --host` and `rollback --host` print a port the daemon refused as a warning, `! port 8788 refused: held by app "api"; app "web" cannot have it`, and keep the deploy: they read `warnings` on the reload row, which sproutd after 2026.12.14 sends when the app's own listen port (`dev.port`) is below 1024, another app's or held by another program. The app is live by hostname. A real refusal of the module still rolls back, and a daemon that sends no `warnings` behaves as before.
- Moves to `@sproutboat/runtime` 0.52.2 and `@sproutboat/toolchain` 0.33.0 (Porffor alpha 28). `@sproutboat/dev` is 0.1.7 and only moves its two pins to those versions.
- Saved logins use the OS keychain by default (`Bun.secrets`, service `sproutboat-cli`, one item per `<endpoint host>/<team slug>`), and one metadata file, `logins.json`, replaces `credentials.json` and `profiles.json`: it holds only profile names, endpoints, team slugs, roles, key ids, key names and dates, never a key. When no keychain is available (Linux without a secret service, CI, containers) the key is saved in plain text in `logins.json` (mode 0600) with the warning `no keychain is available here, so the key is saved in plain text`, the file path and `in CI, use SPROUTBOAT_API_TOKEN instead of logging in`; `login --insecure-storage` (or `SPROUTBOAT_INSECURE_STORAGE=1`) chooses the plain file on purpose. The warning is printed once per run, when a key is saved in plain text because no keychain answered (`login`, a login that starts by itself, or the migration below when it saves keys in the file), never by `whoami` or another command that only reads the stored key, and never when the file was chosen on purpose. The first command that needs a login moves existing logins from the old two files after checking each key with the Cloud, drops a key the server refuses and says so (`key refused by the server, dropped`, then `next: sproutboat login --account <team>`), and deletes the old files without a backup (on macOS the old `~/.config/sproutboat` folder is read the same way: its names-only `profiles.json` is read with its `credentials.json` and deleted with it, and a `profiles.json` there that is not the old version 1 format is left alone); each endpoint is checked on its own, so one that does not answer (an old dev endpoint, or no network) holds nothing back: its keys move too, marked `not checked yet` in `whoami` and `profile list`, and are checked the first time a command uses them (a refusal then prints the usual refused-key failure); `profile use`, `profile team` and `logout` never stop because of the older files, and `logout` for an endpoint that does not answer removes the local login with `could not reach <host>, so the key may still work` and `next: delete it under Settings, API keys on <host>`, so `sproutboat --profile <name> logout` drops a profile for an endpoint that is gone. A `profiles.json` in the new shape (version 2) that a build from main wrote is moved into `logins.json` the first time any command reads the logins, with no Cloud call, and deleted. Once `logins.json` exists it is the only store: this CLI never writes `credentials.json` or `profiles.json` again, and ignores a `credentials.json` or `profiles.json` that an older CLI writes later (it does not read, move or delete them). A file in either name that is not a known old format is left alone. Older CLI versions pinned in a project never see `logins.json` (use `SPROUTBOAT_API_TOKEN` in CI); `login` key names are now unique (`CLI on <hostname> (<4 chars>)`, the hostname cut to 18 characters so the name fits the Cloud limit of 32 characters), `whoami` shows where each key lives (the keychain item, the plain file, or the older CLI file for a key not moved yet, plus `not checked yet` for a key moved unchecked) and older keys end with `(older key, id ends <4 chars>)`, `logout` says when it removed a key from the keychain or the plain file, `profile list` shows a table with teams and the store, `profile team <slug>` sets a profile's default team, and a multi-team Cloud command uses the saved default team instead of asking (and asks once whether to save a newly chosen team). `deploy` and other Cloud commands now honor the profile's default team. Known limits: the macOS keychain was run on a real Mac against the real Cloud (login, `whoami`, `profile list`, logout and the move of old logins); the Windows credential manager and the Linux secret service are covered by tests and have not been run on real hardware.
- `SPROUTBOAT_AUTH_USE_KEYRING` (`true` or `false`, also `1` and `0`) chooses where a key is saved, and is read again on every call. `false` saves it in the plain file `logins.json` (mode 0600) with no warning: it is the explicit choice for a server or CI box. `true` requires the OS keychain and fails with `✗ no <keychain> is available here (SPROUTBOAT_AUTH_USE_KEYRING=true)`, one line why and `next: unset SPROUTBOAT_AUTH_USE_KEYRING, or set it to false to use the plain file`; nothing is saved in the file and a login stops before it asks the Cloud for a key. Unset, the default stays the keychain with the plain file as the fallback and its warning. Precedence: the variable, then this call's flag or switch, then the choice saved with the team, then the default. `login --insecure-storage` and `SPROUTBOAT_INSECURE_STORAGE=1` are the same file choice as `false` (they mark the team `insecure` in `logins.json`, and a later `login` without a flag keeps the file for that team); when the variable is also set it wins, so `SPROUTBOAT_AUTH_USE_KEYRING=true` with `--insecure-storage` uses the keychain. The variable governs where a key is saved; a key already stored is read from where it was saved. In CI, `SPROUTBOAT_API_TOKEN` still replaces logging in.
- An older CLI (0.77.1 or earlier) does not see the new logins: they live in `logins.json`, a name no older CLI reads or writes, so it cannot overwrite them. If you must use an older CLI, log in again with it: that creates its own separate login and its own key, in its own `credentials.json` and `profiles.json`, and this CLI ignores those files. Keys from the older CLI are separate from the keys of this CLI, so log out in each one to revoke its key (or revoke them under Settings, API keys).
- `login` and `logout` output follow the status-line style: `login` prints the link and code once with the code in bold, updates a dim `… waiting for approval` line with elapsed seconds every 10 s, stops waiting after 5 minutes with the shared `✗ the login code expired before it was approved` failure and `next: sproutboat login`, and ends with `✓ logged in`; the browser-open and wrong-team notices are amber `!` lines on stderr, and the browser-flow errors for a denied or expired login use the shared failure shape. `logout` names each step (`✓ revoked`, `✓ removed`, `✓ logged out`), writes an amber `!` warning with `next: delete it under Settings, API keys` on stderr when the server was unreachable, and keeps the `still logged in to` and `SPROUTBOAT_API_TOKEN` notes for the other teams.
- `sproutboat --version` prints only the version number on stdout, and the banner line goes to stderr only on a terminal (piped runs print nothing on stderr).
- The top-level `sproutboat --help` command table has no emoji: every command line shows its invocation and one-line description and fits in 100 columns.
- Prompts use the shared style: list choices ask `? <question>` and mark the chosen row with `›` on a raw-mode terminal (arrow keys and Enter), confirmations read `? <question> [Y/n]` with the default letter capitalised, and Ctrl+C or Ctrl+D at any prompt prints one cancel line naming the flags that answer it and exits non-zero instead of an AbortError stack (cli #327). Non-interactive runs never prompt: two stored teams fail with three aligned rows for `--account <team>`, the `account` field of `sproutboat.settings.jsonc` and `SPROUTBOAT_ACCOUNT`, and `init` without a terminal fails with aligned rows for `--template <name>`, `--list-templates` and `--yes`.
- `build --target sproutd` prints the same status lines as the other builds: `✓ compiled <seconds>` (or `inputs unchanged · module.so reused`) and `✓ built <name> for sproutd`, with a `run it:` hint; `--verbose` adds the target and kit, folder, module size and sha256, vars, baked vars, bindings and secrets. `init` ends with `✓ created <name>` and a `  next:` hint instead of the old `Next:` and `After "sproutboat login"...` lines, and the login-then-deploy explanation is now in `init --help` and the README. `check`, `types`, `init` and `dev` accept `-q`/`--quiet` (errors and the final line) and `--verbose` (project or file paths and dev's runtime listen line), using the shared output flags from `src/command-output.ts`. `dev` hides the runtime's `Porffor native fetch server listening on ...` line by default and shows it dim under `--verbose`.
- The remaining command errors use the shared shape: an empty project directory, invalid project config, bundler and source-check failures, `domains` and `secrets` errors, `delete` without a terminal, an unknown `init --template` (the template list moved to `next: sproutboat init --list-templates`), `login --token` refused (`the key you gave was refused by <host>`) and a refused key during `deploy` (printed once, before any upload, with the team and host). `dev` prints `✗ candidate sprout exited before becoming ready` with a next step instead of a raw stack trace, `usage:` errors wrap under 100 columns with the usage on its own indented lines and `GLOBAL_USAGE` split across lines, and `secrets put` and `secrets bulk` no longer print a short-secret warning before a failed write.
- `build`, `check`, `types`, `init` and `dev` print status lines in the same column style as `deploy --host`: `build` prints `✓ compiled <seconds> · cache hit|miss` and `✓ built <name>`, with `-q` keeping only the final `✓ built` line and `--verbose` adding the target and output path; a compile over 10 s prints `… compiling 10 s` every 10 s, updated in place on a terminal and as a new line per 10 s when piped; `check` prints `✓ checked <name>` with a dim `entry` and `compat` block; `types` prints `✓ wrote` and `✓ types`; `init` prints `✓ created` and `✓ updated` lines with warnings as `!` on stderr; `dev` prints `… building`, `✓ running`, `… rebuilding` and `✓ reloaded` status lines. Durations use seconds with one decimal and `<0.1 s` under a tenth instead of milliseconds.
- Cloud `deploy` prints the same status lines as `deploy --host`: a head line `hello-app → acme`, then `✓ bundled`, `✓ uploaded`, `… building` with `queued, position 1`, `✓ built 4.1 s · peak memory 742 MB` and `✓ live <url> · generation 1`, instead of the key-value block, the `Bundling`/`Uploading`/`Building` rows, the `|` log lines and the `Created` banner. `--verbose` brings back route reasoning, the compat note, bindings, hashes, the apply note and the Cloud build `|` lines; `-q` prints only errors and the final line. Cloud deploy now accepts `--verbose` and `-q` (they were refused as host-only flags). The profile and endpoint header lines are omitted for the default profile and endpoint, show for any other target with dim values, and are dropped from the dry-run plan; `--dry-run` ends with `✓ dry run          nothing built or uploaded`. Durations use seconds with one decimal and `<0.1 s` under a tenth.
- `whoami` checks every stored team's key against the Cloud in parallel and prints one line per team with its display name when it differs from the slug, its role and key name, then the default team when more than one team is listed and the email from the first key that answered, instead of checking one key in a key-value block. A refused key for a single team (the only stored team, or `--account <t>`) prints `✗ the key for team <t> was refused by <host>`, `it was revoked or has expired` and `next: sproutboat login --account <t>`; in a listing of several teams a refused key is one compact line on stderr, `✗ <t>  key refused: it was revoked or has expired`, followed by `  next: sproutboat login --account <t>`, and the other teams keep their rows; a refused `SPROUTBOAT_API_TOKEN` names the variable and points to Settings, API keys; an unreachable Cloud prints an amber `!` line on stderr. With no stored login it says `✗ not logged in` and `next: sproutboat login` instead of the not-a-Cloud text. The profile and endpoint lines are omitted for the default profile and endpoint, and a `store` line says where each key lives.
- The update notice is no longer red, and it no longer prints on every command. A slim version line, `sproutboat 0.78.0 (update available 0.79.0)` with only the new version in green and one dim `  update: <command for how this copy was installed>` line under it, opens `login`, `init`, the first question of a command that asks one, and bare `sproutboat` (or `help`). Commands that print a report show the same notice at most once a day per machine. `kv`, `d1`, `r2`, `queues`, `tail`, `run`, `dev`, `complete`, `--json`, `-q` and piped runs print nothing extra. It goes to stderr (top-level help: stdout) with `process.stderr.write`, so Bun no longer paints it red. `--version` prints this line on stderr when stderr is a terminal and `sproutboat 0.78.0` on stdout as before. The control-plane skew message ends with the same `update:` line instead of always saying `bun add -g`.
- No em or en dash is printed any more: `check passed: <name>`, `host build: runs here, not deployable`, `watching for changes, ctrl-c to stop`, the binding table, the command list title (`sproutboat: Build and deploy ...`), the project name error (`must be a lowercase slug of 3 to 32 characters`) and a few errors in `@sproutboat/dev` 0.1.5.
- Warnings and errors are written to stderr with `process.stderr.write`, not `console.error`, so Bun no longer paints a whole line red on a terminal; only the `✗` mark is red.
- Failures that have a fix print one shape: `✗ what happened`, one line of why, `  next: <the command>`, each under 100 columns. `kv`, `d1`, `r2`, `queues` (verbs the Cloud has no route for), `versions` and `rollback` on a Cloud now say `✗ kv namespace list is not available on Sproutboat Cloud` with the reason and the one command that works, instead of a 300-character sentence. `init` into a folder that already has the files ends with `next: sproutboat init <another-name>`.
- `sproutboat run` on a program this machine cannot start prints `✗ cannot start dist/hello-app: it is a Linux x86-64 program and this machine is macOS arm64` and `next: sproutboat dev` (or `chmod +x` for a file that is not executable), not Bun's stack trace.

### Fixed

- `sproutboat dev` starts on machines without a system C compiler again: a host dev build now disables Zig's `-O0` UBSan trap, which aborted the app at startup on Porffor's deliberately wrapping hash arithmetic (cli #328). `@sproutboat/dev` is 0.1.6.

## [0.77.1] - 2026-12-15

A first `sproutboat build` on a new machine works again: 0.76.0 and 0.77.0 failed with `no uSockets.a` until another kind of build had run once. `@sproutboat/dev` is 0.1.4.

### Added

- `d1 migrations list | apply --host user@box` applies a project's D1 migrations to an app on a sproutd server over ssh, with the same `d1_migrations` table as `--local` and `--remote`. `--sproutd-state <dir>` does it for a state folder on this machine. See `docs/deploy-host.md`.

### Changed

- `d1 migrations` orders files as Wrangler does (by leading number, so `2_` runs before `10_`), reads `migrations_pattern` and `migrations_table`, skips dotfiles and folders, and stops with `No migrations present at <folder>` when the folder is missing. `apply --yes` skips the confirmation. The tracking table name is quoted, as Wrangler does.
- `sproutboat build` prints `… first build      downloading the toolchain` once when it downloads Zig on first use, hidden by `-q`, with the URL, size and cache path under `--verbose`; nothing is printed when the archive is already cached.

### Fixed

- `sproutboat build` on a machine that had never built before failed with `no uSockets.a at ~/.cache/porffor/deps/uWebSockets-...-musl-sa-x86_64/...`: the default build linked against a uSockets folder that only a `--standalone` build creates. It now links the one it prepared. Affected 0.76.0 and 0.77.0.

## [0.77.0] - 2026-12-15

The platform packages no longer carry Zig, so an install is about 52-57 MB smaller; the first build that needs Zig downloads it once into the cache. The Intel macOS binary is now ad-hoc signed like the Apple Silicon one. `@sproutboat/dev` is 0.1.3.

### Changed

- The Intel macOS binary is now ad-hoc signed, like the Apple Silicon one. Its signature used to be Bun's own Developer ID signature, which no longer matched the file.
- The platform packages (`@sproutboat/cli-<os>-<arch>`) no longer carry Zig, so an install is about 52-57 MB smaller (darwin-arm64 147.8 MB unpacked becomes 95.6 MB; the packed download 97.9 MB becomes 45.6 MB). The first build that needs Zig downloads the pinned archive (0.16.0, about 55 MB, SHA-256 checked) into `~/.cache/sproutboat`, unpacks it there (about 455 MB), and prints `… first build      downloading the toolchain` once. Unpacking needs `tar` with xz support: on Linux that is the `xz` tool (`xz-utils` on Debian and Ubuntu); without it the build stops and says so. A standalone `build`, a build for `linux-x86_64` and a host build with no C compiler need it; `build --target host` with `cc` on the machine and a Cloud deploy do not. The archive stays in the cache, so a damaged unpacked copy is repaired with no new download, and the sproutd compile kit (`deploy --host`, `build --target sproutd`) seeds its own Zig from the same file, so one download serves both; an archive the kit fetched first is reused by a standalone build.
- Offline or behind a block, the first build stops with what to do: retry with a network, put the archive at `~/.cache/sproutboat/zig-archive-0.16.0-<arch>-<os>.tar.xz`, point `SPROUTBOAT_ZIG_URL` at a `file://` URL or a mirror, or `SPROUTBOAT_ZIG` (`SPROUTD_ZIG` for the kit) at a Zig 0.16.0 binary. A download that does not match the pinned SHA-256 is refused and nothing is cached. A kit compile that failed because the kit could not fetch Zig names the same ways out. The "first compile downloads about 455 MB of Zig" line of `build --target sproutd` and `deploy --host` now prints only when the kit has no Zig to use, so it no longer shows up when the archive is already in the cache.
- `@sproutboat/dev` 0.1.3: `ensureZig` no longer looks for a `zig.tar.xz` next to the executable, keeps the verified archive in the cache, takes an `onDownload` callback, and `ensureZigArchive` takes an options object (cache root, URL, expected hash, fetcher, `onDownload`) where it took the cache root. The Zig download notice is one log event with `toolchainDownload: true`; `setDefaultLog` sets where events go outside a `withLog` scope. The compile keys of standalone builds change once (the toolchain file is part of the integration identity), so each project recompiles once.

## [0.76.0] - 2026-12-14

`deploy --host` builds on the box by default: the CLI bundles the handler and the box compiles it with its own sproutd kit, falling back to a local build when the box cannot compile. The status lines name the commit a release was built from and, on live and rollback, how long ago it was deployed. `deploy --host` also reads `wrangler.toml`.

### Changed

- `deploy --host` builds on the box by default. The CLI bundles the handler, sends the project to the box, and `sproutd build` compiles it there with the box's own Bun and kit, under `systemd-run --user --scope -p MemoryMax=<cap>` and a box-wide build lock, into `releases/<time>/`; the switch, reload, health check and rollback are the ones a local build gets. Nothing has to be installed on your machine. It builds locally, with the kit of the box's sproutd version, when the box cannot compile (a serve-only install, under about 1.5 GiB of free memory, no `systemd-run`, an assets-only project) or the compile is killed by a signal (143 or 137), and one `! build on box` line says why. A compile that sproutd refuses (exit 1 or 2) fails with that exit code and no fallback. The build line now says where it ran: `✓ built            on box · 6.8 s` or `✓ built            locally · 7.6 s`.

### Added

- `deploy --host --build box|local` forces where the build runs. `--build box` on a box that cannot compile is an error that says why; `--kit` builds locally and cannot be combined with `--build box`. `rollback --host` only relinks a release that is built already and has no `--build`. Works with sproutd 2026.12.14 as released.
- `deploy --host` reads a `wrangler.toml` project (sproutd 2026.12.14 or newer on the box; an older one is refused before anything is built). On the box it is staged as the `wrangler.jsonc` the kit writes for it, with `main` on the bundle; a TOML date or time is refused with its key. A build here uploads the `wrangler.jsonc` the kit wrote (the kit always writes that name and removes a `wrangler.json` from its output folder, so a `wrangler.json` project no longer looks for a file the kit does not write). Wrangler's order (`wrangler.json`, `wrangler.jsonc`, `wrangler.toml`) decides which file is used.
- `deploy --host` records the git commit and the deploy time in the release's `build.json` (a `deploy` key: short and full sha, `dirty` for uncommitted changes in the project folder, and the time; nothing about git outside a repository), and prints them: `✓ copied  <release> · b4c5d6e` (`b4c5d6e-dirty` with changes; `✓ release` for a build on the box), `✓ live  <release> · b4c5d6e · deployed now`, and `↩ rolled back  serving <release> · a1b2c3d · deployed 12 min ago`. `rollback --host` prints the same on `live` and `restored`, read from the release's `build.json` on the box. A release without the key prints only its id. sproutd 2026.12.14 ignores the extra key. `--verbose` adds the full sha.
- `deploy --host` says what to do when the daemon refuses an app with `assets` because the service runs without `--experimental` (the unit `sproutd service install` writes has none, on either build). docs/deploy-host.md has a "Static assets" section with the systemd drop-in, and its Limits list the untested and unmeasured parts of the build on the box.

## [0.75.0] - 2026-12-14

Adds `deploy --host` and `rollback --host` for a Linux server that runs sproutd, and moves to `@sproutboat/runtime` 0.52.1 and `@sproutboat/toolchain` 0.32.1. The runtime now delivers queue batches to a Worker whose default export is a class (a `WorkerEntrypoint`) in the embedded transport that sproutd and Sproutboat Cloud use; the toolchain's Porffor stage compiles a little faster. `@sproutboat/dev` is 0.1.2 and only moves its two pins to those versions.

### Added

- `deploy --host user@box` and `rollback --host user@box`: deploy to one Linux server that runs sproutd (set up with `sproutd service install`) over your own ssh, with no root and nothing stored. It checks the box first (ARM is refused with "sproutd has no ARM release yet" before anything is built or copied), builds with the kit of the box's sproutd version, copies `releases/<time>/`, switches `current` by rename, reloads that one app and waits for the verdict. It prints one status line per step (`✓ built`, `✓ copied`, `✓ health check`, `✓ live`, or `✗ health check` and `↩ rolled back`); `--verbose` (no short flag; `-v` stays the version) adds the detail and the build report, `-q` keeps the errors and the last line. Piped output has the same text and symbols as a terminal, without colour (`NO_COLOR` turns the colour off on a terminal too). A first build that has to download the toolchain prints `… first build      downloading the toolchain` (not with `-q`). Each app records its owner (`cli` or `alchemy:...`) and the CLI only touches its own unless `--force`; a per-app lock held by the ssh session stops two deploys at once; the last 5 releases are kept. `--host` is on `deploy` and `rollback` only, and does not combine with `--api-url`, `--profile`, `--account` or `--env`. Secrets are never copied (docs/deploy-host.md).
- `bundleHandler` returns `inputs`: every file the bundler read, as real absolute paths, including files outside the project (a monorepo's `../shared/util.js`) and under `node_modules`. The sproutd compile kit uses it to notice an edit outside the project folder.

## [0.74.1] - 2026-12-09

0.74.0 was never published to npm: its release stopped at the `@sproutboat/dev` step, because that package's files had changed under the version 0.1.0 that was already on npm. 0.74.1 carries everything in 0.74.0 (below) plus `@sproutboat/dev` 0.1.1, which holds the updated pins (`@sproutboat/runtime` ^0.52.0, `@sproutboat/toolchain` ^0.32.0, `@sproutboat/assets` ^0.4.1, `@sproutboat/emit` 0.1.3, `@sproutboat/wire` 0.23.4) and a corrected note on which interfaces a sprout listens on. Use 0.74.1 where you would have used 0.74.0.

## [0.74.0] - 2026-12-09

Moves to `@sproutboat/runtime` 0.52.0 and `@sproutboat/toolchain` 0.32.0 (with `@sproutboat/assets` 0.4.1, `@sproutboat/config` 0.7.1, `@sproutboat/emit` 0.1.3 and `@sproutboat/wire` 0.23.4), adds `sproutboat build --target sproutd`, and makes a standalone binary listen on 127.0.0.1 by default.

What the new runtime and toolchain bring:

- A computed `import(x)` no longer stops the build. React Router, Remix, Astro and openauth server builds carry one; it now resolves what workerd resolves (`cloudflare:workers` and `cloudflare:sockets` work, any other specifier rejects with `Module not found`).
- Body readers (`text()`, `json()`, `arrayBuffer()`, `blob()`, `bytes()`, `formData()`) return a Promise, as in workerd, from compatibility date 2026-10-27. `request.arrayBuffer().then(...)` used to throw, which made every POST with no body to an Alchemy Effect Worker a 400.
- `CompressionStream` and `DecompressionStream` no longer hang when an app writes, closes and only then reads.
- A `fetch()` that asks for Cloudflare image resizing (`cf.image`) is refused with a clear error from compatibility date 2026-12-15, instead of quietly returning the original image.
- Static assets now include dotfiles, so a site's `/.well-known/` files (security.txt and the like) are uploaded as they are with Wrangler. `.git`, `node_modules`, `.assetsignore`, `.DS_Store`, `.env*` and `.dev.vars*` are still never uploaded.
- A streamed request body is dropped once the app has answered, in the runtime and in a standalone binary, so an app that reads only part of a body no longer holds the rest in memory.
- A standalone binary's `Request` keeps `cf` from compatibility date 2026-12-15, and `clone()` carries it.
- Porffor patches for CPU-heavy code: string `+=` appends in place, number comparisons and `Math.imul` / `Math.clz32` are compiled inline, recursive calls no longer allocate a function record each, and typed array element access is inlined. Compiled output changes, so every generation is rebuilt.
- Storage capture takes a baseline of every existing database in a scope before it goes on, so a dormant Durable Object or an unused D1 database reaches the log. Nothing changes without the host turning it on.
- The standalone build's object cache is split by compile flags, so a `--release` build and a normal build stop rebuilding every object after each other. The shared uWebSockets build is done once per cache key, so concurrent builds no longer fail with a half-built tree.

### Added

- **`sproutboat build --target sproutd --kit <dir | version>`** compiles with the compile kit of a sproutd release instead of a checkout. The kit is downloaded, checked against its checksum and cached; a damaged cache repairs itself, and a cold compile prints progress. It needs a sproutd release that ships the kit.
- **`sproutboat build --target sproutd` skips the compile when nothing it depends on changed.** The module is reused when the kit version, the bundle, the wrangler file and the build settings are the same; anything it cannot prove unchanged compiles as before.
- **`sproutboat build --target sproutd`** writes the folder `sproutd serve` reads: `module.so`, your wrangler file as it is, and `build.json` (the binding names compiled into the module, and which vars serve fills from the wrangler file). `sproutboat build --target sproutd --out dist && sproutd serve ./dist` works end to end. It compiles against a built sproutd generation (`--sproutd <checkout> --generation <dir>`, or `SPROUTBOAT_SPROUTD` and `SPROUTBOAT_GENERATION`; operators only until the compile kit ships). String `vars` are not baked into this module: the build declares each name as an environment-backed binding, as a secret is, and `sproutd serve` reads the value from the wrangler file when it starts, so a changed var is a redeploy of the same module. A var that is not a string, and every binding name (KV, D1, R2, queues, Durable Objects), stays compiled in. Secrets go in `.dev.vars` or `secrets.env` beside `module.so`; a build never writes them. It refuses `--env` and a config that is not wrangler.json or wrangler.jsonc.

### Fixed

- **A bundle that imports `cloudflare:node` gets a clear refusal.** `build`, `check` and `deploy` name the module and say a handler can import `cloudflare:workers` and `cloudflare:sockets`, instead of Bun's "Could not resolve ... Maybe you need to bun install", which pointed at the wrong fix.
- **A 403 that is not a role problem no longer says "this key's role cannot do that".** The advice follows the Cloud's reason: a role refusal keeps the Owner / Admin sentence, a team the key is not a member of says to use another team with `--account`, and any other 403 (a quota, for example) shows the Cloud's own message.

### Changed

- **The CLI tries every address of the API host.** When a name resolves to several addresses and one does not answer, a read request is retried on the next one, and a request with a body is retried only when it surely never reached a server (refused, unreachable, DNS or TLS handshake failure) or the edge answered `sb-edge-refused`. A reset or a timeout after the request was sent is reported, never sent twice. Host, SNI and certificate checks stay on the name. Proxies are unchanged.
- **`build --target sproutd` links the module split and in parallel by default**, as the Cloud builder does, so the module's bytes match the Cloud's. `SPROUTD_LINK_SPLIT_KB` and `SPROUTD_LINK_JOBS` in the environment still win.
- **A standalone binary listens on 127.0.0.1 by default** (with `@sproutboat/toolchain` 0.32; it used to listen on every interface). `SB_HOST=*` (or `all`) listens on all interfaces, as workerd's `-s http=*:8080` does, and `SB_HOST=<address>` binds one address. `--deploy-files` now sets `SB_HOST=*` in the Dockerfile and `fly.toml`, because a published port and Fly's proxy reach the binary from outside it. A binary run by hand, behind a reverse proxy on the same machine, or under systemd socket activation needs nothing. A binary that is reached from another machine, for example a load balancer, must set `SB_HOST=*` (`docs/standalone.md`).

## [0.73.0] - 2026-12-02

The dev engine is now a library, `@sproutboat/dev` (first published with this release), so Alchemy's local provider can run a Worker on Sproutboat's engine without starting the CLI.

### Added

- **`@sproutboat/dev`: the dev engine as a library** (a workspace package, `packages/dev`). `createDevEngine({ stateDir, buildDir, log })` gives `serve` / `update` / `stop` for a Worker given as modules plus Cloudflare metadata, the shape the Cloud takes, so another tool (Alchemy's provider) can run a Worker locally without starting the CLI. It runs the Cloud's emit checks, compiles for this machine and serves it on a stable url that survives updates; a failed update keeps the old build serving. No `process.exit`, no signal handlers, no console output (lines arrive through `log`). Bun only: under Node it fails with a typed error that says to run with Bun. A missing toolchain is a typed error with the fix, never a fallback to workerd.

- **`@sproutboat/dev`: file-safe resource ids and `.dev.vars` for a library host.** A KV namespace, D1 database or R2 bucket a Worker pins by id may carry any characters (Alchemy's are `dev:<uuid>`): the engine turns the id into a safe file name, and `engine.resourceFile(id)`, `resourceFile(stateDir, id)` and `pinnedResourceId(id)` name the SQLite file the broker opens, so a host can apply D1 migrations to it. `resolveDevVars` (Wrangler's `.dev.vars` and `.env` rules, moved from the CLI's `env-file.ts`, which re-exports it) is exported for a host that reads secrets the way `sproutboat dev` does.

### Changed

- **`sproutboat dev` is a thin wrapper over `@sproutboat/dev`.** The compile, toolchain, BearSSL and uWebSockets code (`compile.ts`, `toolchain.ts`, `targets.ts`, `bearssl.ts`, `fetch-pinned.ts`, `dev-assets.ts` and their vendored archives) moved into the package, and the stable proxy, the candidate swap, the broker and the sprout run from it. The CLI keeps arguments, file watching, Ctrl-C and the console output. Behaviour is unchanged. `@sproutboat/emit` is now ^0.1.2, the Cloud's version.

## [0.72.0] - 2026-12-01

The CLI works with a Sproutboat Cloud only (the Community endpoint kind is removed), `kv`, `r2`, `d1` and `queues` use Wrangler 4's spellings and `kv key`, `kv bulk`, `r2 object` and `d1 execute` print what Wrangler 4.170.0 prints (breaking: local dev storage by default, `--remote` is the deployed store), and `secrets.required` is enforced by `deploy`. **Deploy the Cloud first:** a Cloud that predates `secrets.required` refuses the key by name, and the CLI stops rather than send the deploy without the guard. Pins: `@sproutboat/runtime` ^0.51.5 (a bound secret with no value reads `undefined`, an empty one `""`), `@sproutboat/toolchain` ^0.31.1 (Porffor patches P18 and P19), `@sproutboat/wire` 0.23.3; `@sproutboat/emit` ^0.1.1 as in 0.71.0.

### Added

- **`secrets.required` (Wrangler's list of secrets a Worker cannot run without) is enforced.** In a `wrangler.jsonc` or `wrangler.toml` (each `env.<name>` says its own list; it is not inherited), `deploy` stops before anything is built or uploaded when a required name is neither stored on the app nor in `--secrets-file`, with Wrangler's message ("The following required secrets have not been set: ..."; a first deploy, which has no app to put a secret on, is told to use `--secrets-file`; an empty value in the file counts, as in Wrangler). An unset secret reads `undefined` (as on Cloudflare), so app code can fail open; this is the guard. The list is sent in the spec (`required_secrets`; `deploy --prepare-out` writes it into spec.json for a Git push), so the Cloud refuses the same deploy from any client, and refuses `secrets delete` of a name the live version requires (a deploy that no longer lists it lifts that). `dev` follows `wrangler dev`: with `secrets` in the config (`secrets: {}` counts) only the required names (and a name that overrides a var) are read from `.dev.vars` or `.env`, the process environment is read in the `.env` branch and a non-empty value there beats the file's (as `CLOUDFLARE_INCLUDE_PROCESS_ENV=true` does for a declared name without `secrets`), and a missing one warns "Missing required secrets: ...". `types` already writes the required names of the `--env` asked for (differences from `wrangler types`: with no `secrets` anywhere this CLI does not infer secret names from `.dev.vars`, and with environments but no `--env` it writes the top-level interface, where Wrangler writes one per environment). `deploy --dry-run` never fails on a missing required secret (it warns), as in Wrangler. `--secrets-file` takes JSON `{"NAME": "value"}` as well as dotenv (a null leaves the name out), and an empty value is sent and counts as set, as in Wrangler (a deploy used to skip it with a warning). The `--module` / `--sproutd` upload always sends the list, so one that stops requiring clears it. With no `secret:list` permission the deploy goes up and the Cloud's answer is shown in the same words. The legacy `sproutboat.jsonc` `secrets` list stays a warning. **Deploy the Cloud first:** one that predates the rule refuses the key by name, and the CLI stops rather than send the deploy without the guard.

### Changed

- **`kv`, `r2`, `d1` and `queues` use Wrangler 4's spellings as their primary names.** `kv namespace create | list | delete | rename`, `kv key put | get | list | delete <key> (--binding <BINDING> | --namespace-id <id>)`, `kv bulk put | get | delete <file> (--binding | --namespace-id)`, `r2 bucket create | list | info | delete`, `r2 object get | put | delete`, `d1 create | list | info | delete | execute | migrations` and `queues create | list | info | delete`, with Wrangler's flags where there is behaviour behind them (`--binding`, `--namespace-id`, `--new-name`, `--json` on `list` and `info`, `-y` / `--skip-confirmation`, `-f` on `kv bulk delete`, `--remote`). The spellings this CLI had (`kv create`, `kv list`, `kv rename`, `r2 create`, `r2 list`, `d1 rename`, `queues rename`, and the namespace-first `kv key put <namespace> <key>`, `kv bulk put <namespace> <file>`, `kv export <namespace>`) keep working as aliases that no longer appear in the help. Wrangler flags Sproutboat does not honour (`--preview`, `--jurisdiction` / `-J`, `--location`, `--storage-class` / `-s`, `--update-config`, and `--local` on a resource verb) are refused with their reason (exit 2) instead of "unknown option". `kv key delete` deletes without asking, as Wrangler does (see the entry on local storage below). `--force` on `kv bulk delete` is Wrangler's `-f` (see the entry on printing what Wrangler prints).
- **On Sproutboat Cloud, the resource verbs and the KV key commands say so instead of calling a route that does not exist.** `kv namespace create | list | delete | rename`, `r2 bucket create | list | info | delete`, `d1 create | list | info | delete`, `queues create | list | info | delete`, `kv key --remote`, `kv bulk --remote` and `kv export` (and their aliases) exit 1 with "<command> is not available on Sproutboat Cloud yet" and what works: the Cloud creates storage when `deploy` sees the binding, `d1 execute --remote` and `d1 migrations apply --remote` run SQL, `r2 object --remote` manages objects. They no longer read a credential or call `/api/*`, which a Cloud does not serve. `d1 execute` and `d1 migrations` are unchanged.
- **Breaking: `kv key`, `kv bulk` and `r2 object` act on local dev storage by default, as in Wrangler 4; `--remote` is the deployed store.** They used to act on the deployed store only. Local is the files `sproutboat dev` keeps in `.sproutboat/dev` (or the directory of `--persist-to <dir>`), read and written through the broker dev runs, so a key or object written by the command is the one the dev server reads and the other way round; no credential is read and no endpoint called. `--local` is accepted; `--local` with `--remote`, or `--persist-to` with `--remote`, is refused. The namespace or bucket has to be a binding of the project in the current directory (`--binding`, a pinned `--namespace-id`, or the old positional name). `kv key get` of a missing key prints `Value not found` and succeeds, as Wrangler does, and `r2 object get` says `The specified key does not exist.` Output is Wrangler's (see the entry on printing what Wrangler prints). `kv key delete` deletes without asking, local or `--remote`, exactly like Wrangler 4.170.0 (`-y` is not a flag of `kv key delete`, as in Wrangler). `kv key | bulk ... --remote` on a Sproutboat Cloud says it is not available yet, as before. Scripts that relied on the deployed store add `--remote`. `kv export` is unchanged (deployed only).

- **Breaking: `kv key`, `kv bulk`, `r2 object` and `d1 execute` print exactly what Wrangler 4.170.0 prints** (stdout, stderr, JSON and exit codes), in the release that made them local by default. What changes for a script:
  - `kv key get` writes the value's raw bytes (`--text` decodes it and adds a newline); it used to print `{ "key", "value" }` JSON. A missing key prints `Value not found` on stdout (it was stderr).
  - `kv key list` prints an array of `{ "name", "expiration"?, "metadata"? }`, not `{ "keys", "cursor" }`. `--limit` and `--cursor` are gone: Wrangler has neither, and lists every key.
  - `kv key put` takes a value or `--path <file>` (a file is stored byte for byte) and now honours `--ttl`, `--expiration` and `--metadata`. A value on stdin is gone: Wrangler has none. `kv key get --output` and `--force` are gone too; redirect stdout.
  - `kv bulk get` prints `{ "<key>": { "value" } }`, `kv bulk put` and `kv bulk delete` print `Success!`, and `get` and `delete` read strings or `{ "name" }` objects (they read `{ "key" }` before). `kv bulk delete` without `-f` / `--force` asks in a terminal and otherwise goes ahead after printing Wrangler's "Using fallback value in non-interactive context: yes" line; it used to refuse without `--yes`. `-y`, `--yes` and `--skip-confirmation` still work there.
  - Progress lines (`Resource location: local`, `Writing the value ...`, `Creating object ...`, `Downloading ...`, `Executing on local database ...`) are on stdout, where they were on stderr. `r2 object` says `Creating object`, `Upload complete.`, `Downloading`, `Download complete.`, `Deleting object` and `Delete complete.` and no longer reports sizes or the etag.
  - `d1 execute` prints the progress lines, then JSON (`🚣 N commands executed successfully.` after local runs, `🚣 Executed N commands in X.XXms` after remote ones), or a table in a terminal. `--json` prints only JSON, and an error is `{ "error": { "text" } }` on stdout. A local result's `meta` is `{ "duration" }`, as in Wrangler (`changes`, `last_row_id` and the rest are gone; a remote result keeps the Cloud's).
  - `kv key delete -y`, `kv key | bulk --preview` and `kv key | bulk --jurisdiction` are refused like any flag Wrangler's command lacks or this CLI does not honour.
  - A bad argument exits 1, as in Wrangler (it was 2), with Wrangler's words (`Unknown argument: limit`, `Missing required option: ...`, `Not enough non-option arguments: ...`). The resource verbs (`kv namespace create`, ...) and `d1 migrations` keep exit 2.
  - What is not copied, because it would be wrong here: Wrangler's `wrangler <version>` banner, `✘ [ERROR]` frame (errors keep this CLI's `✗ message` and usage line on stderr), help dump after a usage error and "open beta" warning; the `(id: ...)` of a store whose id this CLI does not keep; `.wrangler/state/v3/d1` (it is `.sproutboat/dev/d1`); SQLite's ` at offset N: SQLITE_ERROR` suffix (bun:sqlite gives no offset); `d1 execute --remote --file`, which runs the file as one request rather than Wrangler's import flow; `d1 execute --persist-to` without `--local`, which still works; the bucket of `r2 object` is a binding name (not a `bucket_name`), and a key must follow the Cloud's key rules (an empty key is refused); `r2 object get` creates no file for a key that is not found (Wrangler leaves an empty one); `r2 object put` still infers the content type from the file's extension; a JSON file that does not parse says `Could not parse <file> as JSON: ...`, and for an unreadable file only the first line of Wrangler's message is matched; the bulk-delete prompt in a terminal is this CLI's own (on stderr); `d1 execute --preview` is an unknown argument; the notes the config loader prints (`! ...`) still reach stderr, also under `--json`.
  - Golden outputs: `test/wrangler-golden/` holds what `wrangler@4.170.0` printed for 81 commands (`capture.ts` records it again), and `src/wrangler-golden.test.ts` compares this CLI with it.

- **A Cloud build that ends in `abi_rejected` prints the Cloud's whole explanation, a sentence to a line,** instead of one headline: what differs from the generation, the shared units when the builder reports them, the likely cause, and that no CLI version causes it (the shared runtime of an app is the generation's own, whichever CLI emitted the app). Every other failure keeps its one-line headline.

### Removed

- **The Community endpoint kind.** The CLI works with a Sproutboat Cloud only: an endpoint that does not answer `GET /v1/config` like a Cloud is refused by `login`, `whoami`, `deploy`, `deployments`, `tail`, `domains`, `secrets`, `delete`, `d1 execute --remote` and `r2 object`, with a message that says so. The Community code paths are gone: `deploy --artifact` and the prebuilt-artifact upload, version listing and rollback against a self-hosted server, the token-only Community login, resource provisioning on deploy, and the Community halves of `deployments`, `tail`, `domains`, `secrets`, `delete`, `d1` and `r2 object`. `versions` and `rollback` keep their message that a Cloud has no version history yet. A profile an older CLI stored for a self-hosted server stays readable, and `sproutboat logout --api-url <url>` forgets it. `kv`, `d1`, `r2` and `queues` `create | list | info | rename | delete` and the `kv` contents commands still call the Community API routes and are not part of this change.

## [0.71.0] - 2026-11-29

`check` and `deploy` refuse a `wrangler.jsonc` handler that reads `env` as a global (`--allow-legacy-env` turns it back into a warning). Pins: no pin moves (`@sproutboat/emit` ^0.1.1, `@sproutboat/runtime` ^0.51.4, `@sproutboat/toolchain` ^0.31.0, `@sproutboat/wire` 0.23.2 as in 0.70.0).

### Added

- **A `wrangler.jsonc` project whose handler is written for `sproutboat.jsonc` gets a warning.** Renaming the file switches the handler to Workers semantics (`fetch(request, env, ctx)`, bindings that return Promises), and a handler that reads `env` as a global breaks on every request. `check`, `build`, `dev` and `deploy` now print a warning when the entry file or a relative module it imports reads a free `env.X`. It stays quiet when `env` is a parameter, an import or a declaration anywhere it is read, and `build` and `dev` only warn (`check` and `deploy` refuse it, see Changed).

### Changed

- **`check` and `deploy` refuse a `wrangler.jsonc` project whose handler reads `env` as a global.** The warning from the Added entry stopped nothing, and a handler written for `sproutboat.jsonc` fails on every request once the file is renamed. `check` now reports it as an error (exit 1) and `deploy` stops before it logs in, creates storage or builds, with a message that says what is wrong, how to fix it (take `env` as the handler's second argument, `fetch(request, env, ctx)`, and `await` every binding call) and links to [the handler page](https://sproutboat.com/docs/concepts/handler). `--allow-legacy-env` on either command turns the error back into the warning, for a false positive; `build` and `dev` still only warn. A Git deploy's build runs the CLI without that flag, so a false positive there needs the code changed.

## [0.70.0] - 2026-11-29

Build steps in `deploy` output (a Cloud that sends them), `init` writes `wrangler.jsonc`, `versions`/`rollback` say plainly they are not on Cloud yet, and a warning for a declared secret with no value. Pins: no pin moves (`@sproutboat/emit` ^0.1.1, `@sproutboat/runtime` ^0.51.4, `@sproutboat/toolchain` ^0.31.0, `@sproutboat/wire` 0.23.2 as in 0.69.0).

### Added

- **`sproutboat deploy` prints a Cloud build's steps.** A Cloud that sends build steps (Initializing build environment through Deploying) now gets a heading in the log when the build moves to a step and, when the build is over, a summary of what each step took (rounded once, so 119.6 s is "2 min", never "1 min 60 s"). Peak-memory lines no longer show a memory cap. A Cloud that does not send steps prints exactly as before, and resuming a log by id is unchanged.

### Changed

- **`sproutboat init` writes `wrangler.jsonc`, with the current compatibility date, and the next `check` is clean.** The hello starter and the four templates (`api-d1`, `jobs`, `realtime-room`, `site-api`) used to write the deprecated `sproutboat.jsonc`, so the first `check` after `init` warned about the file `init` had just made. They now write a Wrangler-shaped `wrangler.jsonc` (`compatibility_date` is 2026-11-23, the newest date this CLI gates a behavior on: handlers get `(request, env, ctx)` and the app's own code gets `process` and `Buffer`); the template READMEs say how to run them on Cloudflare. Existing `sproutboat.jsonc` projects are untouched and keep working.
- **`versions` and `rollback` say plainly that a Sproutboat Cloud has no version history yet.** They only ever worked against a self-hosted Community server; on a Cloud they ended in `404 not found`. They now stop before any request with one line that names `sproutboat deployments list` and says to check out the code you want live and deploy it again, and `--help` and the README mark them as self-hosted Community only. A Cloud rollback needs the build's assets to be kept after the next deploy, and they are not (they are removed once nothing live refers to them).
- **A deploy warns about a declared secret that has no value.** A name in `secrets.required` (or the legacy `secrets` list) that the app does not hold and `--secrets-file` does not set used to deploy silently and throw `secret not set` at the first request that read it. The deploy now prints a warning naming it and the two ways to set it. It is a warning, not a refusal, because `secrets put` needs the app to exist, so a first deploy can only set its secrets with `--secrets-file` or just after. With a key that lacks `secret:list` nothing is known, so nothing is claimed.

## [0.69.0] - 2026-11-29

Pins: `@sproutboat/emit` ^0.1.1 (accepts the `exports` metadata field of Alchemy's Cloudflare provider); no other pin moves. Needs a Cloud that carries the emit unit (production has it since 2026-11-29); an older Cloud is handled by the fallback below.

### Changed

- **`sproutboat deploy` uploads your bundle, not a module it emitted itself ("one deploy format").** The CLI still bundles your project (resolving `node_modules` is better done here, as with Wrangler), then uploads the bundled module and Cloudflare-shaped metadata made from your config (`kind: "bundle"`, design 032); the Cloud emits and compiles it, so what a deploy compiles no longer depends on the CLI version that sent it. Secrets from `--secrets-file` ride in the same request and land with the build (no window where the app is live without them), so `--secrets-file` now works with `--no-wait`. Service bindings are resolved by the Cloud.
- **The legacy upload (`kind: "generated"`) is kept for what a bundle cannot carry yet**: a worker that reads its assets under a `compatibility_date` before 2026-11-22, a bundle over 4 MiB of code, a Cloud with no bundle builder or that does not take the kind (the CLI says so in one line and falls back), and `SPROUTBOAT_UPLOAD=generated` (an escape hatch).

## [0.68.0] - 2026-11-27

Pins: `@sproutboat/runtime` ^0.51.4 and `@sproutboat/toolchain` ^0.31.0 (`@sproutboat/wire` 0.23.2, `@sproutboat/config` ^0.7.0 and `@sproutboat/assets` ^0.4.0 unchanged). Release it together with the Cloud generation swap to Porffor alpha 26: the runtime and toolchain pins need no other Cloud change, but apps compiled by this CLI as standalone executables use alpha 26.

### Changed

- **Porffor alpha 26.** Standalone builds (`--standalone`, `SPROUTBOAT_PORFFOR_CHANNEL`) use Porffor alpha 26 from `@sproutboat/toolchain` 0.31.0; `alpha-26` is now the default and only channel, and `alpha-25` is an error that says it is no longer supported. The toolchain refuses `node:ffi` in compiled app code (raw native access).

### Performance

- **SHA-256 is about five times faster on x86-64 for large inputs** (`@sproutboat/runtime` 0.51.4). `crypto.subtle.digest` and HMAC-SHA-256 use the CPU's SHA extensions when it has them and keep the reference block everywhere else; the result bytes do not change. A Worker hashing 20 blocks of 64 KiB per request went from 4.3 ms to 0.86 ms on a 4-vCPU EPYC host.

### Fixed

- **A sort or temporary table in SQLite no longer fails with `unable to open database file`** (`@sproutboat/runtime` 0.51.3). Embedded SQLite keeps temporary tables and statement journals in memory under a heap limit, and a failed open names the file. Needs a Cloud on the alpha 26 generation.

## [0.67.1] - 2026-11-27

Pins: `@sproutboat/runtime` ^0.51.2 (`@sproutboat/toolchain` ^0.30.0, `@sproutboat/wire` 0.23.2, `@sproutboat/config` ^0.7.0 and `@sproutboat/assets` ^0.4.0 unchanged).

### Fixed

- **The arrow form of a Worker handler passes `check` and `deploy`.** `export default { fetch: (req, env, ctx) => ... }` is valid on Cloudflare and was rejected by the source check; `@sproutboat/runtime` 0.51.2 accepts it, and this release picks it up.

## [0.67.0] - 2026-11-26

Pins: `@sproutboat/runtime` ^0.51.0, `@sproutboat/toolchain` ^0.30.0 and `@sproutboat/wire` 0.23.2 (`@sproutboat/config` ^0.7.0 and `@sproutboat/assets` ^0.4.0 unchanged). This release is Cloudflare compatibility wave 2: `node:crypto` has `scrypt`, `scryptSync` and `timingSafeEqual`, so Better Auth and OpenAuth bundle and hash passwords in milliseconds on the Cloud.

### Added

- **`node:crypto` `scrypt`, `scryptSync` and `timingSafeEqual`.** Better Auth and OpenAuth import them; the shim had none, so the bundle failed (or, with a pure-JS scrypt aliased in, one password hash took 27 s). `scryptSync` and `scrypt` check `N`, `r`, `p` and `maxmem` the way OpenSSL does and run the runtime's native scrypt; `timingSafeEqual` throws Node's errors (`ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH`, `ERR_INVALID_ARG_TYPE`). Needs `@sproutboat/runtime` 0.51.0 and a Cloud on the compat wave 2 generation.

## [0.66.0] - 2026-11-26

Pins: `@sproutboat/runtime` ^0.50.0, `@sproutboat/config` ^0.7.0, `@sproutboat/assets` ^0.4.0, `@sproutboat/wire` 0.23.1 and `@sproutboat/toolchain` ^0.29.1. This release is Cloudflare compatibility wave 1: every stored secret is bound at deploy, `dev` serves assets first like the edge, any JavaScript identifier is a binding name, `d1 migrations apply` takes a `database_name`, and the source check no longer trips on strings or caught imports.

### Added

- **Binding, secret and `vars` names are any JavaScript identifier** (`AuthDb`, `BetterAuthSecret_text`), as on Cloudflare, not only UPPER_SNAKE. Needs `@sproutboat/config` and `@sproutboat/runtime` from compat wave 1.
- **A deploy binds every secret the app stores**, declared in the config or not (Cloudflare binds them all): the names are read from the Cloud before the build and baked into the module, with a `secrets` line saying which. `sproutboat dev` binds every entry of `.dev.vars` the same way. A secret put after the last deploy is bound by the next one.
- **`sproutboat dev` serves static assets like the edge**: a file that matches is answered before the Worker runs (unless `run_sprout_first` names the path), with `_redirects`, `_headers` and `not_found_handling` for page navigations, so a Worker that never calls `env.ASSETS` gets its folder.
- **`.assetsignore`** at the asset root is honoured (gitignore style): an Astro build's `_worker.js` is no longer uploaded as a public file.
- **`d1 migrations apply <database_name>`** takes the `database_name` of a wrangler.jsonc entry as well as the binding name.

### Fixed

- The source check reads code, not text: `import('node:buffer')` in an SDK's error message, a script written in a template, a caught `import(`node:sqlite`)` and `"Buffer" in globalThis&&` no longer fail `check`. A bundle's renamed entry exports (`export{x as D}`) no longer collide with its own names at compile.

## [0.65.0] - 2026-11-25

Runtime and toolchain pins unchanged: `@sproutboat/runtime` ^0.49.2 and `@sproutboat/toolchain` ^0.29.1. This release reads `wrangler.jsonc`, `wrangler.json` and `wrangler.toml` as written, gives a Wrangler file Cloudflare's `compatibility_date` meaning, and allows app names up to 51 characters (the Cloud must also be updated for names over 32).

### Added

- **`wrangler.jsonc`, `wrangler.json` and `wrangler.toml` are the project file.** A Cloudflare project deploys unchanged: `name`, `main` (any path), `compatibility_date`, `vars` (any JSON value), `kv_namespaces`, `d1_databases` (with per-database `migrations_dir`), `r2_buckets`, `durable_objects` with `migrations`, `queues` as `producers` and `consumers` (a queue is consumed only when listed under `consumers`), `triggers.crons`, `services`, `assets`, `ratelimits`, `secrets.required`, `limits.cpu_ms`, `workers_dev` and `env.<name>`. `--env` and `CLOUDFLARE_ENV` select an environment. Cloudflare products Sproutboat does not run load with one warning each; harmless fields are silent. All 41 files of `cloudflare/templates` are in the tests.
- **`sproutboat.settings.jsonc`** holds what is Sproutboat's: `account`, `name`, `limits` and an `env` block. `deploy` sends `spec.limits` and prints where each value came from; `SPROUTBOAT_LIMITS_MEMORY_MB`, `SPROUTBOAT_LIMITS_WALL_MS` and `SPROUTBOAT_LIMITS_STORAGE_MB` override it.
- **A Wrangler file's `compatibility_date` is Cloudflare's.** An older or missing date runs as 2026-11-22, so a template with a 2025 date gets `(request, env, ctx)` handlers and Promise-returning bindings like on Workers; a later date is kept, and `check` and `deploy` say which date the build uses. The legacy `sproutboat.jsonc` keeps Sproutboat's own dates.
- **The config a build tool generates is followed.** When `.wrangler/deploy/config.json` points at one (the Cloudflare Vite plugin writes it), that file is read instead, as Wrangler does, with its `main` and `assets.directory` rebased onto the project; run your build first.
- `assets.run_worker_first` patterns keep Wrangler's meaning: its `*` matches any characters, `/` included, so each `*` becomes `**` here (`/api/*` now also covers `/api/a/b`).
- **App names up to 51 characters** (was 32) for Wrangler files and the Cloud: the daemon takes app ids of 64 characters, and an id is the name, `_` and 12 hex digits. Needs a Cloud and hosts that accept the longer name.

### Changed

- **`sproutboat.jsonc` is legacy.** It still works, with a deprecation note on stderr. The project file is the first of `wrangler.json`, `wrangler.jsonc`, `wrangler.toml`, `sproutboat.jsonc` in the directory or the nearest parent. When both a Wrangler file and `sproutboat.jsonc` exist the Wrangler file wins, and `deploy` refuses while the ignored file still carries an `account`, a `migrations_dir` or pinned ids.
- `--env` is no longer refused for commands that read a project; a legacy file still refuses it.
- A Wrangler file is never written to: `deploy` pins no ids into it.

## [0.64.0] - 2026-11-25

Runtime and toolchain pins unchanged: `@sproutboat/runtime` ^0.49.2 and `@sproutboat/toolchain` ^0.29.1. This release finishes `tail --recent` on the Cloud and makes Cloud calls survive a request limit.

### Added

- **`sproutboat tail --recent` prints the time of each stored line.** When the Cloud's logs route sends the time the host stored each line, the output starts every line with the local time (`2026-11-24 16:21:03.448`); a line an older host stored still prints, indented to line up. Against an older Cloud or host, with no stamps at all, the output is unchanged. `--format json` includes `times` when the Cloud sent them.
- **`secrets put` and `secrets bulk` print the Cloud's warning for a secret the app does not declare.** Such a secret is stored but never reaches the Worker's `env`; the warning says so and prints the exact fix line.

### Fixed

- **A Cloud call over its request limit waits instead of failing a deploy halfway.** On a 429 with `Retry-After` (or `retry_after_s` in the body) the CLI prints a `waiting` line and retries, up to five times and up to 65 seconds each. A longer wait, or a route that handles 429 itself (domains, data), fails as before, now with `this API key is over its request limit; try again in <n> s`.

## [0.63.0] - 2026-11-23

Runtime and toolchain pins unchanged: `@sproutboat/runtime` ^0.49.2 and `@sproutboat/toolchain` ^0.29.1. This release is the Sproutboat Cloud work of the closed-alpha gate: a certificate wait, `delete`, the app limit and `tail`.

### Added

- **`sproutboat tail` on the Cloud.** It streams the app's live events from `GET /v1/apps/<app>/tail` with the same flags and output as `wrangler tail` (`--format`, `--status`, `--method`, `--sampling-rate`, `--search`, `--outcome`), reconnects when the server ends a session and while the Cloud API restarts (an install answers 5xx for about 15 seconds), and Ctrl-C ends it with exit 0. `--recent [--lines <n>]` prints the last lines the app's host holds, oldest first (up to 1000, default 100; `--sprout` is the old name). `--name <project>` and `--account <team>` work outside the project directory. Refusals say what is wrong (no such app, a key without the scope, a bad `--lines`).
- **`secrets put` warns on a value shorter than 8 characters.** The secret is still stored; the warning says the app's logs hide a secret only from 8 characters up, so a shorter one shows in `sproutboat tail` and the dashboard if the app prints it (`secrets bulk` warns too).

### Fixed

- **`deploy` no longer presents a dead address as live on a new team.** A team's first HTTPS certificate (a wildcard for `<team>.sproutboat.app`) takes about two minutes, and until then the printed URL fails the TLS handshake. After the app is applied, `deploy` now reads the certificate state the Cloud reports for the platform name and waits for it (a progress line, up to 3 minutes; `SPROUTBOAT_CERT_WAIT_MS` changes the limit, `0` skips the wait). If it is still pending or failed, it prints `! Created <app>, but its address is not ready yet` with the reason instead of the done line. A Cloud that reports no certificate state is not waited on.
- **`sproutboat delete` works on the Cloud.** It called a Community route and got 404. On a Cloud it now deletes the app of the project (or `--name`, `--account` picks the team) with `DELETE /v1/apps/<app>`, asks first like `wrangler delete` (default no), and `--force`, `-f`, `--yes` or `-y` skip the question; without a terminal one of them is required. A key with only `app:delete_own` is told what it lacks.
- **A new app over the team's app limit stops before anything is uploaded.** `deploy` asks `GET /v1/limits` first (`new_app_refusal`) and prints the Cloud's own message, instead of building for 35 seconds and failing at the end. Older Clouds still refuse at the build.

### Changed

- Internal: a comment policy for the source (only what the code cannot say) and a repaired tagged-release runtime-comparison harness. No user-visible change.

## [0.62.0] - 2026-11-23

New runtime: `@sproutboat/runtime` 0.49.2 (toolchain, wire and assets unchanged, 0.29.1, 0.23.0 and 0.3.2). Sproutboat Cloud's runtime generation is unchanged: 0.49.2 only changes the dev-only broker transport.

### Changed

- **Runtime 0.49.2.** `sproutboat dev` starts an app at `compatibility_date` 2026-11-20 or later again. The prelude asks for the acknowledgement gate from that date and only the embedded transport defined `__sbGateRaw`, so the app died at startup with `ReferenceError: __sbGateRaw is not defined`. The broker transport now defines it with the gate off.

### Added

- **`process` and `Buffer` for the app's own code from `compatibility_date` 2026-11-23, and `process.env` holds its vars and secrets.** Workers with `nodejs_compat` has a global `process`, and since `nodejs_compat_populate_process_env` (implied at 2025-04-01) its `process.env` is filled from the text bindings. The same now holds here. Before this date only dependency files in `node_modules/` got a `process` and `Buffer`, so a pre-bundled provider output (Alchemy's Effect bundle) that reads `process.platform` while it loads died at init with `Cannot get property of null`. From 2026-11-23 every project JS and TypeScript file that uses them gets the binding, and `process.env` mirrors the string `vars` and the secrets (a secret is still read on first use, and one that is not set reads `undefined`); KV, D1 and other bindings, and non-string values, are not in it, as in Workers. Earlier dates answer as before: dependency files get a `process` with an empty `env`, the handler's own code gets none.
  This is a binding in each file that names `process`, not a property of `globalThis`: `typeof process` and `globalThis.process` in a file that never names `process` as a free identifier are still `undefined`.

### Fixed

- **A bundle at compatibility date 2026-11-17 or later can list `node:crypto`'s ciphers, hashes and curves while it loads.** The shim gains `getCiphers()`, `getHashes()` and `getCurves()` (empty lists). Effect's `NodeCrypto` layer calls `crypto.getCiphers().includes(…)` at load, and the missing function was inlined as `undefined`, which ended the app at init with a message-less `TypeError` (Alchemy).

## [0.61.0] - 2026-11-23

New runtime and toolchain: `@sproutboat/runtime` 0.49.1 and `@sproutboat/toolchain` 0.29.1 (wire and assets unchanged, 0.23.0 and 0.3.2). This is the runtime Sproutboat Cloud has run since 2026-11-23.

### Changed

- **Runtime 0.49.1.** Durable Object RPC reaches the method names an instance answers itself: a class whose constructor returns a Proxy (Alchemy's Durable Object bridge) no longer fails every stub call with "The RPC receiver does not implement the method". `WebSocketPair` is iterable (`const [client, server] = new WebSocketPair()`, as in workerd).
- **Toolchain 0.29.1 (and 0.29.0).** The patched Porffor refuses its own intrinsics in compiled app code: a compile fails with `SB_INPUT_REFUSED` when a module other than the entry, the runtime or the shared prelude names `Porffor` or an intrinsic (`__Porffor_*`, `__<Builtin>_*`, `__ecma262_*`). The entry is trusted, so a standalone build of your own entry is unchanged. Rolldown's CommonJS interop helpers (`__toESMCache_node`, `__toESMCache_esm`) are not refused.

### Fixed

- **A compiled Alchemy v2 Worker no longer answers every request with 500.** Porffor patch P15 repeats the block function-order pass until it settles, so a function moved up no longer ends up behind a callee declared later (which was never compiled and threw a TypeError with no message).

## [0.60.0] - 2026-11-22

New runtime and wire: `@sproutboat/runtime` 0.49.0, `@sproutboat/wire` 0.23.0 and `@sproutboat/assets` 0.3.2 (toolchain unchanged, 0.28.0). This is the runtime Sproutboat Cloud has run since 2026-11-22.

### Changed

- **A Cloud deploy with `compatibility_date` 2026-11-22 or later no longer warns when the assets do not fit in the module.** From that date a Cloud worker's `env.ASSETS.fetch()` reads the files it has not got in its module from the Cloud's asset store (the files the deploy uploads and the edge serves), so assets that fit under the 1 MiB static-data limit still bake into the module and the rest stay out with no warning; the `assets` line says the worker reads them from the Cloud's asset store. An older or missing date keeps the warning and now says to set `compatibility_date` 2026-11-22 or later. The constant is `ASSETS_STORE_MIN_DATE`, next to `SERVICE_BINDINGS_MIN_DATE`. It needs a Cloud whose runtime and hosts read the store, which Sproutboat Cloud does since 2026-11-22.
- **Runtime 0.49.0.** `env.ASSETS.fetch()` serves from a per-deployment directory of the Cloud asset store when the host provides one, so a worker is no longer limited to the assets that fit in its module; from compatibility date 2026-11-22 it answers conditional requests (`304` with the `etag`) for baked and directory assets alike; the request path is percent-decoded before the lookup, as Cloudflare does; and `caches.default.put()` of a streamed asset response stores the body. Analytics Engine gets an index and an exact counter (`query({ limit })` no longer scans every point), and from compatibility date 2026-11-19 drops points older than 92 days, as Cloudflare does.
- **Assets 0.3.2.** `.md` and `.markdown` files are served as `text/markdown; charset=utf-8` instead of `application/octet-stream`.

## [0.59.1] - 2026-11-19

Same toolchain, runtime and wire as 0.59.0 (`@sproutboat/toolchain` 0.28.0, `@sproutboat/runtime` 0.47.0, `@sproutboat/wire` 0.22.7), so there is no generation change.

### Fixed

- **A Cloud deploy bakes the assets into the module only when they fit.** 0.58.1 baked the files into the module whenever the worker reads them (`assets.binding`, or `run_sprout_first` true or a non-empty list), but a module's static data is limited to 1 MiB (1,048,576 bytes, the linker's `static data exceeds module ABI region`), so a site of that size, such as sproutboat.com (1.1 MB, a binding) and the docs site, failed to build in the Cloud. The CLI now measures what the files would add to the module's static data (each file's bytes, its key and manifest entry, the worker's own source and vars, and the runtime's fixed base, with 64 KiB kept free) and bakes them only when the total is under the limit. When they do not fit they stay out, as in 0.58.0, and the deploy warns that `env.ASSETS.fetch` inside the worker will not find those files on the Cloud until the runtime reads the asset store; the edge still serves them. The `assets` line of `deploy`, `--dry-run` and `--prepare-out` says which way the files went and why (it fits, or too big by N bytes).

## [0.59.0] - 2026-11-18

Same toolchain, runtime and wire as 0.58.1 (`@sproutboat/toolchain` 0.28.0, `@sproutboat/runtime` 0.47.0, `@sproutboat/wire` 0.22.7), so there is no generation change.

### Added

- **`workers_dev` in `sproutboat.jsonc` (and a config named with `--config`, such as `wrangler.jsonc`) turns the platform name off, as in Wrangler.** Every Cloud deploy added `<app>.<team>.sproutboat.app` to the app's routes and nothing could stop it, so a site on its own domain was served on a second address. With `"workers_dev": false` the deploy removes that one name (`hosts_patch.remove`) and leaves every other route as it is; true, or no key, adds it as before (Wrangler defaults it to true when the config has no `route` or `routes`; this config has neither, so the default is always true). A Cloud that predates `hosts_patch` gets the live routes back without the name. An app with no route at all is allowed, as in Wrangler, and the deploy says it has no public address. `deploy` prints one `route` line saying whether the name is on or off and why (the config or the default), in `--dry-run` and `--prepare-out` too; `--prepare-out` writes `workers_dev: false` into `spec.json` only when the config says so. A value that is not true or false is an error. Turning the name off in the dashboard lasts only until the next deploy, as in Cloudflare, unless the config says `workers_dev: false`. Wrangler's `preview_urls` has no counterpart here.

## [0.58.1] - 2026-11-18

Same toolchain, runtime and wire as 0.58.0 (`@sproutboat/toolchain` 0.28.0, `@sproutboat/runtime` 0.47.0, `@sproutboat/wire` 0.22.7), so there's no generation change.

### Fixed

- **A Cloud deploy keeps the static assets in the module when the worker reads them.** 0.58.0 left every asset out of the module, so `env.ASSETS.fetch(request)` in a worker answered 404 for every file. The files stay in the module, as before 0.58.0, when `assets.binding` is set (Cloudflare gives the worker `env.ASSETS` only then) or `assets.run_sprout_first` is `true` or a non-empty list of routes. They are still uploaded to the asset store and served by the edge. An app with neither keeps the 0.58.0 behaviour (no files in the module, so a site of about 1 MiB or more still compiles). The deploy prints which of the two it did.

## [0.58.0] - 2026-11-18

Same toolchain, runtime and wire as 0.57.0 (`@sproutboat/toolchain` 0.28.0, `@sproutboat/runtime` 0.47.0, `@sproutboat/wire` 0.22.7), so there's no generation change. Cloud deploys of sites with static assets now work as they do with the operator tool.

### Fixed

- **A Cloud deploy no longer bakes the static assets into the module.** They go only to the Cloud's asset store, where the edge serves them. A site with about 1 MiB of assets used to fail to compile (`static data exceeds module ABI region`).
- **Cloud deploys upload brotli and gzip copies of compressible assets**, so the edge serves them compressed. The rule is the same as the operator tool's: text, JSON, XML, SVG and WASM files of at least 1 KiB, kept when at least 10% smaller. For example, sproutboat.com's `/` is 9,873 bytes instead of 42,456.
- **`.md` and `.mdx` assets are served as `text/markdown; charset=utf-8`.** They used to have no content type, so browsers downloaded them.

## [0.57.0] - 2026-11-17

Built on `@sproutboat/toolchain` 0.28.0 (Porffor alpha 25), with `@sproutboat/runtime` 0.47.0 and `@sproutboat/wire` 0.22.7 kept as in 0.56.1. This is the runtime generation bb0aefe9 that Sproutboat Cloud runs. Every app is recompiled on its next build. **Breaking for standalone builds: Porffor alpha 25 is now the only compiler; alpha 24 is no longer supported.**

### Changed

- **Porffor alpha 25 replaces alpha 24.** Alpha 25 brings faster string and `Buffer` handling, `crypto.subtle` AES-GCM, `stream/consumers` and two compiler fixes. `SPROUTBOAT_PORFFOR_CHANNEL` accepts `alpha-25`; `alpha-24` is refused like the older channels.
- `@sproutboat/runtime` stays on 0.47.0 and `@sproutboat/wire` on exactly 0.22.7. Runtime 0.48.0 carries the storage capture code (switched off), which changes the code every app with bindings compiles, so it ships with its own runtime generation later.
- CI runs Bun 1.4.4, the version Sproutboat Cloud runs.

## [0.56.1] - 2026-11-16

Built on `@sproutboat/runtime` 0.47.0 and `@sproutboat/wire` 0.22.7 (the rest unchanged from 0.56.0). No generation change: apps that build today build to the same bytes.

### Fixed

- **Bundles that merely mention `node:async_hooks` (or another `node:` module) in a string are no longer refused.** The check now looks only at real imports and `require` calls, so libraries such as Effect build; a genuine unsupported import is still refused.
- **Dynamic `import("cloudflare:workers")` works** like the static import (it resolves to `env`, `WorkerEntrypoint`, `DurableObject` and `RpcTarget`).
- **`import.meta` compiles in every form,** with workerd's values: `url` is `file:///bundle/index.js`, `main` is `true`, `resolve()` works, `env`, `dirname` and `filename` are `undefined`. Before, forms other than `url`, `filename`, `dirname` and `main` failed the native build, and those four carried the build machine's path.
- The repository moved to [sproutboat/cli](https://github.com/sproutboat/cli).

## [0.56.0] - 2026-11-16

Built on `@sproutboat/runtime` 0.46.0, `@sproutboat/wire` 0.22.6, `@sproutboat/assets` 0.3.1 and `@sproutboat/toolchain` 0.27.0 (`config` 0.6.0 and `artifact` 0.3.0 unchanged). This is the runtime generation b147117c that Sproutboat Cloud runs. Every app is recompiled on its next build, since the runtime prelude changed. **Breaking for standalone builds: Porffor alpha 24 is the only compiler, and `--with-restore` is gone.**

### Added

- **`sproutboat domains add <host>`, `verify <host>` and `delete <host>` on a Cloud.** A custom domain belongs to the team. `add` claims the hostname and prints the TXT record to publish; `verify` has the Cloud look the record up through two public resolvers and says whether the claim is now verified; `delete` releases the claim (refused while an app still routes it). Once a domain is verified, route it from the project (`routes` in the config; it needs the `domain:write` permission, so an Owner or Admin) and its certificate is ordered at the first visit. `domains list` shows the app's routes and the team's claims, each with its state (`pending`, `verified` or `lost`). Before, these three verbs answered that an operator adds custom domains.
- **`sproutboat deploy --prepare-out <dir>`.** Does everything a Cloud deploy does before its first network call and writes it to `<dir>` instead of uploading: `sprout.generated.js` (the bundled, wrapped source the Cloud compiles), `build.json`, `spec.json` (bindings, crons, queue consumers, and service bindings by name), `assets/manifest.json` and `assets/blobs/<sha256>`. No login, no network, no secrets. It is what the Cloud's builder runs in its sandbox for a Git deploy.

### Removed

- **`sproutboat build --standalone --with-restore`, and with it Porffor alpha 19.** The flag (the `APP ltx-restore --generation DIR --output NEW_DB [--txid N]` startup command) is gone; using it fails with a message that says so. Offline LTX restore will come back later as a plain CLI command, `sproutboat restore`, rather than as something every standalone binary carries (`docs/native-ltx-restore.md` says where it went). If you built with `--with-restore`, drop the flag; a binary built without it behaves as before. The flag was the only reason the CLI still built with alpha 19: its restore objects were compiled against alpha 19's native-fetch C API. The CLI no longer acquires, patches or compiles with an alpha 19 tree. Removed with it: `vendor/ltx-restore/` (the native restore codec and its notices), `src/native-restore*.ts`, the alpha 19 `native` compile path, `porfforArgs`, and `SPROUTBOAT_COMPILE_TIMEOUT_MS` (it only reached the alpha 19 compile; the default build never read it).

### Changed

- **Porffor alpha 24 is the only compiler.** `SPROUTBOAT_PORFFOR_CHANNEL` accepts `alpha-24`; `alpha-19`, `alpha-21`, `alpha-22` and `alpha-23` are errors that say they are no longer supported. Alpha 24 compiles TypeScript namespaces, enums and parameter properties, and decorators, which earlier channels rejected. `sproutboat toolchain doctor` and the artifact manifest name alpha 24 and the patched tree the toolchain ships. A standalone build's server (the uWebSockets shim, the web classes and the HTTP/1.0 edit) comes from sources vendored in `@sproutboat/toolchain` 0.27.0, byte for byte the ones the alpha 19 chain produced.
- **`_redirects` follows Cloudflare's matching** (`@sproutboat/assets` 0.3.1, `@sproutboat/wire` 0.22.6). The whole request path must match, so a trailing slash is significant: `/compare /compare/ 308` redirects `/compare` once and `/compare/` is then served instead of redirecting to itself forever. `:name` matches up to the next `/` and may sit inside a segment, `*` matches anything including `/` and is `:splat` in the target, a static rule beats a dynamic one, and among rules of one kind the first in the file wins. Paths that differ only by a trailing slash match differently from before, with no compatibility date, because the edge serves assets before any app code runs.
- **Durable Objects leave memory when idle** (`@sproutboat/runtime` 0.46.0), from compatibility date 2026-11-21; earlier dates are unchanged. An idle object is evicted and constructed again by its next event, with its storage, alarm and SQLite file kept. A pending timer, an unawaited `fetch`, an open WebSocket or `connect()` socket, or a streamed response keeps an object in memory. `SB_DO_IDLE_MS`, `SB_DO_MAX`, `SB_DO_WAIT_MS` and `SB_DO_QUEUE_MAX` tune it; a standalone binary keeps every object with an open socket in memory. Runtime 0.46.0 also makes SQLite page caches start at 256 KiB and grow on evidence (up to 2 MiB or the database's share of `SB_MEMORY_LIMIT`), which lowers the memory of an app with many databases.

## [0.55.0] - 2026-11-13

### Added

- **`sproutboat init --template <name>` writes a starter, with the shape of `npm create cloudflare`.** Four starters, each standard Workers TypeScript that runs unchanged on workerd, with a README, tests (Node's own test runner, `npm test`), a `tsconfig.json` and a current `worker-configuration.d.ts`: `realtime-room` (a chat room on a Durable Object with hibernating WebSockets: `acceptWebSocket`, tags, `serializeAttachment`, presence, history), `api-d1` (a JSON API on D1 with a migration, validation and keyset pagination), `site-api` (static assets plus `/api/*` routes and KV in one Worker) and `jobs` (a cron trigger that enqueues, a queue consumer with retries and idempotence, KV for state). `--list-templates` prints them. In a terminal `init` asks for the template, the directory, whether to install dependencies and whether to use git (both default to yes); `-y` (`--yes`, `--accept-defaults`) takes every default, `--install` / `--no-install` and `--git` / `--no-git` decide the two steps, and without a terminal nothing runs that a flag did not ask for. `--git` makes a first commit and does nothing inside an existing repository. `init` without `--template` is the hello starter it always was. The starters are embedded in the CLI as text (`src/templates-embedded.ts`, about 90 KiB, rewritten by `bun run templates:embed`), so the compiled executable needs no network or files beside it.
- **`sproutboat dev --ip <address>`.** `dev` listens on 127.0.0.1 as before; `--ip 0.0.0.0` makes it reachable from other machines, as `wrangler dev --ip` does.
- **A project with `assets` and no `main` is a Worker with only static assets, as in Wrangler.** `check`, `dev`, `build` and `deploy` write a small entry into `.sproutboat/assets-only.js` that answers any request no file matched with `env.<binding>.fetch(request)`, so `not_found_handling` (the single-page app shell, the nearest 404 page, or a plain 404) applies as it does on Cloudflare. The assets binding is `assets.binding`, or `ASSETS` when the config names none. Nothing else in the config changes: a project with a `main` is untouched, and one with neither still gets `main must be a relative entry point under src/`.
- **`domains list` works against a Cloud.** It prints the app's routes from its record, marked `built-in` (under `sproutboat.app`) or `custom`. `domains add`, `verify` and `delete` on a Cloud say that custom domains are added by an operator for now and that deploys keep them, instead of calling Community's `/api/projects/<name>/domains`, which a Cloud does not have. `domains` takes `--account <team>`.

### Changed

- **`examples/` holds only what a person reads.** The conformance, stress, runtime-comparison, workers-verbatim and workers-contract fixtures, the Cloudflare pattern ports (`cf-*`), `request`, `upload` and the harness library moved to `test/fixtures/`; `kitchen-sink` and `quote-service`, which are deployed on Sproutboat Cloud and check every generation swap, moved to `dogfood/`. Their deployed names and the `bun run kitchen-sink` scripts are unchanged.

- **`sproutboat types` writes `worker-configuration.d.ts`, like `wrangler types`.** The file declares `interface Env` (and `Cloudflare.Env`, which `import { env } from "cloudflare:workers"` reads) with a type per binding, so a handler is typed as `export default { ... } satisfies ExportedHandler<Env>` and `env.KV`, `env.DB` and the rest autocomplete and are checked. Vars are literal types (`--strict-vars=false` makes them `string`); a Durable Object binding is typed with its class when the entry is TypeScript, so `await env.COUNTER.getByName("a").increment()` is checked. The command takes Wrangler's positional (the file to write), `--env-interface`, `--strict-vars`, `--include-runtime`, `--include-env` and `--check`, which exits 1 when the file is missing or out of date by the hash in its header. `--include-runtime` references the runtime types the CLI ships instead of copying them in, and there is no `--include-main-module`. The ambient types gain the Workers shapes the runtime already had: `ExportedHandler`, `ScheduledController`, `DurableObjectNamespaceAsync` with RPC stubs and `getByName`, `DurableObjectStorageAsync` with `sql`, `FetcherAsync`, `R2ObjectBodyAsync.writeHttpMetadata`, and a `cloudflare:workers` module (`DurableObject`, `WorkerEntrypoint`, `RpcTarget`, `env`). A project at or after compatibility date 2026-09-28 gets no global `env`; earlier ones still do. `dev` and `deploy` refresh the default file when a plain `sproutboat types` wrote it and the config has moved on, and leave one made with other flags alone.

- **`deploy` to a Cloud sends every binding.** KV, D1, R2, queues, Analytics Engine, Durable Objects, rate limiters, the secret names, the assets binding and `triggers.crons` now go to the Cloud in the app record, in a build deploy and a module deploy alike, so `examples/kitchen-sink` runs there with all its bindings. The warning that they were "not sent to the Cloud by the CLI yet" is gone. Each app's Cloud storage is private to it, so the record's resource id is the binding name in lowercase (`DB` is `db`; a queue's is its queue name), and `d1 execute --remote` and `r2 object` address the binding name as before. Every queue is also a queue consumer (`max_batch_size`, `max_batch_timeout` in milliseconds, `max_retries`, `dead_letter_queue`, with Cloudflare's defaults). An account-level `id` in a binding is ignored with a warning. Before anything is uploaded the deploy refuses more than 16 crons, 16 queue consumers or 64 bindings (service bindings included), a cron or resource name the Cloud would refuse, and a `durable_objects` class the entry module does not export. `--dry-run` prints every binding, consumer and cron. A queue's `retry_delay` rides in the binding's config; the record has no field for it yet.
- **`sproutboat dev` relays WebSockets.** The stable port now forwards an upgrade to the sprout and passes frames both ways, so a browser can use a WebSocket or a Durable Object chat under `dev`. Before, the upgrade went through a plain `fetch` and the client got a protocol error. Stopping `dev` closes open sockets instead of waiting for them.
- **`examples/kitchen-sink` is a dashboard.** Every tile calls its real binding: a KV counter, a D1 guestbook that shows the SQL it ran, R2 upload and list, a Durable Object chat over WebSocket (hibernation API), a queue and cron feed read from D1, a service binding to `quote-service`, and secret names. Latency is measured in the worker with `performance.now()` and returned in `Server-Timing`; sizes are measured at build time. The Astro UI is gone; `sproutboat.standalone.jsonc` builds the same app as a standalone binary.

- **Every example is a standard Cloudflare Worker, and CI says so.** `examples/*` are rewritten as TypeScript in the Workers style: `export default { async fetch(request, env, ctx) } satisfies ExportedHandler<Env>`, `scheduled(controller, env, ctx)`, `queue(batch, env, ctx)`, Durable Objects that extend `DurableObject` and are called over RPC (`env.COUNTERS.getByName(name).increment()`), a `WorkerEntrypoint` with an RPC method, every binding call awaited, `await request.json()`, `Response.json()`, and a schema created once instead of on every request. All are at compatibility date 2026-11-18, and each has a README (what it shows, run, deploy, curl lines) and a generated `worker-configuration.d.ts`. `bun run examples:workerd` translates each `sproutboat.jsonc` into a `wrangler.jsonc`, typechecks the entry against the runtime types `wrangler types` generates (no Sproutboat declaration in the program), runs it under workerd with `wrangler dev` and sends the same requests `bun run examples` sends the standalone binary; `bun test` runs it (so the CI check job does), and `bun run examples:types` verifies every `worker-configuration.d.ts` is current and typechecks, also under `bun test`. What is skipped is printed with its reason: `analytics` (`query()` is a Sproutboat extension) and `outbound-fetch` (the private-address refusal is Sproutboat policy) send only the requests Workers can answer. examples/README.md states the two rules the examples follow: standard Workers style, and no test-only code in examples.

- **`examples/conformance`: the binding conformance suite has its own fixture.** The routes and vectors that existed only for tests (login and notes, the crypto vectors with `crypto.scryptVerify`, the async echo, the egress refusals, `/admin/stats`, the direct-transfer tickets, the service-binding probe) moved out of `examples/kitchen-sink/src/index.js` into a worker of their own, with its own checks on both backends (`bun run conformance`, `bun run conformance:standalone`: 34 and 37 checks). `kitchen-sink` is the demo only: the dashboard's API, its limits, the chat room and its cron jobs (77 and 75 checks), no `binary-fixture.bin` in the deployed site, no `ViewCounter` or `QUOTE_URL`. Its routes under `/api`, `/healthz` and the chat (`/api/chat`, the `?probe=1` probe, the 96 KiB history cap) are unchanged. `bun run kitchen-sink` and `kitchen-sink:standalone` still exist and run the demo's checks and then the conformance fixture's. Both harness pairs now share `examples/lib/backends.ts`.
- **`kitchen-sink` is Workers-style and runs on workerd.** Its entry points take `env` as an argument (`fetch(request, env)`, `scheduled(controller, env)`, `queue(batch, env)`), `ChatRoom` extends `DurableObject`, and its tables are created once per process instead of on every request. Running it under workerd found two bugs that Sproutboat's runtime had hidden, both fixed: `env.SESSIONS.list("")` (the pre-2026-10-25 argument, which throws on Workers) and a chat broadcast that sent to a socket already closing. It has a `worker-configuration.d.ts` and JSDoc types for `env`; the entry stays JavaScript because the Code panels excerpt it and the harness compiles it as it is.

### Fixed

- **`deploy` to a Cloud no longer unroutes a custom domain.** A deploy used to write the app's whole `hosts` list as just `<project>.<team>.sproutboat.app`, so a domain an operator had routed (`sbcloud route add risulta.dev`, or `--host` in `tools/sbcloud-deploy`) was dropped by the next `sproutboat deploy`, silently. It now sends `hosts_patch: { add: [that name] }`, which the Cloud merges into the live list when the record is written (for a deploy from source, when the build is applied, so a domain added while it builds is kept too). Routes the deploy did not add stay, as `wrangler deploy` leaves dashboard routes alone when the config declares none. Against a Cloud that predates `hosts_patch` the CLI merges the live routes itself and says so. Needs no Cloud change to work, and is atomic once the Cloud has it.

### Changed

- **`sproutboat types` writes `worker-configuration.d.ts`, not `sproutboat-env.d.ts`, and its positional is the output file.** A positional that is an existing directory is still read as the project directory. The old file is removed when it is still exactly as the old command generated it; commit the new one and add it to your tsconfig `include`. The old file declared `env` as a global for every date; the new one declares `Env`, and `env` only for dates before 2026-09-28, where it is the only way to reach the bindings.

## [0.54.0] - 2026-11-11

Built on `@sproutboat/runtime` 0.44.0, `@sproutboat/wire` 0.22.4 and `@sproutboat/toolchain` 0.24.2 (runtime and wire from 0.43.0 and 0.22.3). Runtime 0.44.0 adds service bindings between Cloud apps from compatibility date 2026-11-18; every app is recompiled on its next build, since the runtime prelude changed. The Cloud-only features below need a Cloud control plane with sproutboat-cloud#42, #45 and #49; remote D1 and R2 also need a host whose agent serves the data routes (sproutd#93).

### Added

- **Profiles: `--profile <name>` and `SPROUTBOAT_PROFILE`.** A profile is an endpoint, its stored credential and a default team, so one machine can hold a Community login and a Cloud login side by side and say which one a command uses. `login --profile <name>` makes one (it fixes the endpoint, so `--api-url` must match when the profile exists), `logout` and `whoami` act on the profile in use, `profile list` shows them and `profile use <name>` changes the default. `whoami` and `deploy` now start with two lines, `profile` and `endpoint`, so a deploy never goes somewhere unannounced. A profile and an endpoint that name different places (`--profile cloud --api-url <community>`, or the same pair in the environment) are an error. Precedence: `--api-url` and `--profile`, then `SPROUTBOAT_API_URL` and `SPROUTBOAT_PROFILE`, then the default profile, then `https://dash.sproutboat.com`; `--profile` beats `SPROUTBOAT_API_URL` and `--api-url` beats `SPROUTBOAT_PROFILE`.
- **Global flags with Wrangler's meanings, accepted before or after the command:** `-c, --config <file>` (the project's config file; its directory is the project), `--cwd <dir>`, `-e, --env <name>`, `--env-file <file>` (repeat it; later files override earlier ones) and `-v, --version`. `dev` and `run` still take `--env` and `--env-file` as before, now through the same parser, and `--flag=value` works. A flag a command cannot honour is refused (`deploy --env staging` exits 2 instead of deploying), a repeated single-value flag takes its last value, and everything after `--` is left alone.
- **`r2 object get | put | delete <bucket>/<key>`, with Wrangler's flags.** `get` takes `--file <path>` or `--pipe` (bytes to stdout) and, with neither, writes `./<key>` like Wrangler; `put` takes `--file` or `--pipe` plus `--content-type`, `--content-disposition`, `--content-encoding`, `--content-language`, `--cache-control` (short forms `--ct --cd --ce --cl --cc`) and `--expires`, and uses the file's type when no content type is given; `delete` is idempotent. On a Cloud endpoint `<bucket>` is a binding from `r2_buckets` and the objects live in the app's bucket on its host, 64 MiB each. A key follows the Cloud's rules (1 to 1024 bytes of UTF-8, no control character, no backslash, no empty, `.` or `..` segment) and a bad one is refused with the reason before anything is sent. A download is an inert attachment (`application/octet-stream`, `nosniff`, `CSP: sandbox`), so the object's own type is read from `x-object-content-type` (only when it was stored) and shown in the note; a PUT always declares its length. `data:read` (get) and `data:write` (put, delete) are the grants: a key without one is told which, and how to get it (the "Deploy and data" or "Read data" key preset). A rate limit and a busy host say when to retry; a backup capture, a full quota (507) and a failed audit each have their own message; a 502 or 503 from a Cloud host that does not serve R2 yet says "remote D1/R2 isn't available on this Cloud host yet". `--profile`, `-c` and `--cwd` work as everywhere, and an unknown option is refused. Unlike Wrangler there is no local mode yet (`--local` is refused with the reason, and remote is the default), since dev keeps R2 objects in its broker store. On self-hosted Community `get` reads through the existing route by bucket name, and `put` and `delete` report that they are not supported yet. Follows sproutboat-cloud#49 (docs/host-data.md); real data needs a host agent that serves the R2 routes.
- **`deployments list | status | tail <id>`.** `list` shows the 10 most recent deployments of the project in this directory, newest first, with the live one marked; `status` shows what is live and whether a host applied it; both take `--json`. On a Cloud endpoint a deployment is a build (`GET /v1/apps/<app>/builds`): `tail <id>` follows it server-side, from its first log line to its end state, so a deploy that was detached with Ctrl-C can be picked up again; it exits 1 when the build failed or was cancelled, and Ctrl-C only stops following (exit 130, the build keeps running). On self-hosted Community a deployment is a version, `list` and `status` read `/api/projects/<app>/deployments`, and `tail` says there is nothing to follow. Needs sproutboat-cloud#49 for the build list.
- **`secret` is `secrets`, and `secrets bulk [file]` takes Wrangler's bulk file.** `secret bulk` reads JSON `{"NAME": "value", "OLD": null}` (a null deletes) or a `.env` file (no deletes), from the file or stdin, at most 100 entries, and refuses a bad name or value by name before sending anything. On a Cloud endpoint it is one `PATCH /v1/apps/<app>/secrets`, so one new version. `secrets put`, `delete` and `bulk` now wait for a host to apply that version, as `wrangler secret put` deploys at once (the Cloud already re-ships the same module with the new sealed secrets as a new record generation); `--no-deploy` returns as soon as the change is stored, which is what they did before. A host that fails to apply it is an error with the host's reason. Self-hosted Community still applies secrets on the next deploy or restart of the app (it has no redeploy route), so `--no-deploy` changes nothing there and `bulk` is one call per name.
- **`d1 execute` and `d1 migrations create | list | apply`, with Wrangler's semantics.** `d1 execute <database> --command <sql> | --file <path>` runs every statement of the script in order, in one transaction, against the local dev database (`.sproutboat/dev/d1/<BINDING>.sqlite`) unless `--remote` is given, as Wrangler does; it prints JSON (`[{ results, success, meta }]`) when `--json` is passed or stdout is not a terminal. `<database>` is a binding from `d1_databases`. `--persist-to <dir>` moves the local state, `--yes` skips the remote `--file` confirmation. Migrations are `migrations/NNNN_<name>.sql` (the top-level `migrations_dir` in `sproutboat.jsonc` changes the folder; `create` starts at 0001 and goes one past the highest), applied in order, each in one transaction with its row in the `d1_migrations` table (`id`, `name`, `applied_at`, Wrangler's schema); the first failing migration is rolled back, the earlier ones stay applied, and the command exits 1. A terminal asks before applying; CI does not. `--remote` needs a Sproutboat Cloud endpoint and its `POST /v1/apps/<app>/d1/<BINDING>/query` (`data:write` to change data, `data:read` to SELECT only; a key without the grant is told which one and how to get it). A busy host, a rate limit, a refused statement (`refused`), a SQL error (with its statement number), a paused backup capture, a memory limit and a full quota each get their own message; a 502 or 503 from a Cloud host that does not serve D1 yet says "remote D1/R2 isn't available on this Cloud host yet". On self-hosted Community it says it is not supported yet. Follows sproutboat-cloud#49 (docs/host-data.md); `--profile`, `-c` and `--cwd` work as everywhere.
- **`login` on a Sproutboat Cloud endpoint is the device-code flow (RFC 8628).** It prints a code and a link, opens the browser when it can, and stores an account API key (`CLI on <hostname>`, Developer at most) for the team you approve. `logout` revokes that key on the server and then forgets it; `whoami` shows the team, the key and its access, and exits 1 when not logged in. `--account <team>` preselects a team.
- **`deploy` to the Cloud builds from source.** It bundles the project, uploads the generated source by sha256 (skipped when the Cloud has it), asks the Cloud to build it, streams the build log (`  | ` per line), then prints `✓ Built in 4.1 s · peak memory 742 MB (cap 1200 MB)` and waits for a host to apply the generation the build wrote. Assets go up by hash first. A dropped log stream resumes from the last line and then falls back to polling; Ctrl-C cancels the build (exit 130); `--no-wait` returns once the build is accepted and prints `/v1/builds/<id>`; `--dry-run` says it would build in the Cloud. A queued build the builder is holding back shows why (for example `waiting for memory (1172 MB available, a build needs 1600 MB)`) and keeps waiting. A failed build prints its reason, its peak memory when known, and exits 1; a Cloud with builds off or no builder says so, and a 429 shows the Cloud's message. Then it prints `https://<app>.<team>.sproutboat.app`. `--module app.so` and `--sproutd` with `--generation` stay as operator paths; a team key's module upload is refused with "modules are built by the Cloud; run \`sproutboat deploy\` without --module". Logged out in a terminal it logs in first; with no terminal it fails naming `SPROUTBOAT_API_TOKEN`. Other bindings and crons in `sproutboat.jsonc` are not sent yet and the deploy warns.
- **`SPROUTBOAT_API_TOKEN` always wins over a stored login** (`SPROUTBOAT_TOKEN` stays as the older name). `SPROUTBOAT_ACCOUNT` and an `account` field in `sproutboat.jsonc` choose the team, like Wrangler's `account_id`. Several teams can be stored per endpoint.
- **The deploy target is the endpoint you are logged in to.** The CLI asks it what it is (`GET /v1/config`) and deploys the Cloud way or the Community way. There is no `--cloud` flag, since Wrangler also has one target chosen by credentials.

- **`secrets put`, `list` and `delete` work on a Sproutboat Cloud app,** by name through `/v1/apps/<app>/secrets`, independent of deploys like `wrangler secret`. An app that is not deployed says to deploy first or pass `--secrets-file` on the first deploy; a 403 names `secret:write` or `secret:list`. `secrets` takes `--api-url` and `--account`.
- **`deploy --secrets-file <file>` (Cloud)** reads a `.dev.vars` or `.env` file and merges its values into the app's secrets. A build deploy never puts them in the build spec (stored in plaintext): once the build is ready they are set with `PATCH /v1/apps/<app>/secrets` and the deploy waits for that newer generation, so on a first deploy the app is briefly live before its secrets land; it cannot be combined with `--no-wait`. A module deploy sends `secrets_patch.set` in its PUT. A deploy never replaces or wipes the app's secrets, and never reads `.dev.vars` by itself.
- **`deploy` to the Cloud sends service bindings.** Each `services` entry is resolved to the same team's Cloud app of that name (`GET /v1/apps`) and sent as a `service` binding plus a `services` id map. A callee that is not deployed, a binding to the app itself, or a `compatibility_date` before 2026-11-18 fails before anything is uploaded, with the fix named. `examples/kitchen-sink` is on 2026-11-18. Depends on the Cloud secrets contract and on service binding support in sproutd.

### Changed

- The docs link in `--help` now points to https://sproutboat.com/docs (docs.sproutboat.com redirects there).
- **`build --standalone` skips LTO unless you pass `--release`** (or set `SPROUTBOAT_RELEASE=1`). Units still compile at `-O3`; only the link changes. Cold builds are faster and the link takes about 90 MB instead of 1.1 to 1.6 GB, at some request throughput: see docs/standalone.md, "Dev and release builds", for the measured numbers. `--release` is the old `-flto -O3` build, so publish binaries with it. Release and non-release binaries have separate build-cache entries. `deploy` and non-standalone builds are unchanged.
- **The default endpoint is `https://dash.sproutboat.com`** (it was `https://dashboard.sproutboat.com`).
- **Credentials live in `~/Library/Preferences/sproutboat` on macOS,** Wrangler's choice. The old `~/.config/sproutboat/credentials.json` is still read, and the next login writes the new place. Elsewhere nothing moves.
- **`sproutboat --help` is shorter and plainer.** The tagline no longer says "on your own VPS", so it fits the Cloud and a self-hosted server alike. Each command has one short line (the detail is in `sproutboat <command> --help`), internal terms like "native-fetch sprout", "broker" and "id-less storage bindings" are gone, `delete` is under SHIP, and `kv` says it covers keys, bulk data and exports. Every command has its own emoji (`run` is 🏃, `rollback` is ⏪), and the ones that drew one cell wide now carry U+FE0F so the columns line up. A GLOBAL FLAGS section lists `-h, --help` and `-v, --version`, and the footer points to `--help` for a command's options.
- **Profiles live in a new `profiles.json`; `credentials.json` does not change.** `sproutboat init` pins the CLI in each project, so one machine often runs several versions, and every older CLI keeps reading `credentials.json` exactly as before (version 1: `activeApiUrl` plus one credential per endpoint URL). `profiles.json` next to it holds the profile names, the default profile and each profile's endpoint, and refers to the credential in `credentials.json` instead of copying it. Only a second profile on an endpoint that already has one carries its own credential in `profiles.json`; `credentials.json` then holds the credential of the profile most recently saved or switched to (`login`, `profile use`) on that endpoint. Nothing to do when you upgrade: the endpoint you were logged in to becomes the `default` profile and every other stored endpoint a profile named after its host (`dash.sproutboat.com`, `localhost-8787`). Reading changes nothing on disk; the first login, logout or `profile use` writes `profiles.json`. If you ran a pre-release build that wrote a version 2 `credentials.json`, it is converted back on first use (and `credentials.v1.json`, if present, can be deleted).

### Fixed

- **A command never ignores a flag it does not know, and a URL is never a project directory.** In 0.53.1, `sproutboat deploy --api-url https://dash.sproutboat.com` read the URL as the project directory, and `--api-url=https://…` was ignored, so the deploy went to the saved endpoint (a stored Community login, say) instead of the one named. Now every command checks its options before it runs: an unknown one stops it with exit 2 (`unknown option --dry-runn (did you mean --dry-run?)`), `--flag=value` works for every flag that takes a value, and a positional that looks like `https://…` is refused where a project directory or a name goes, with a pointer to `--api-url`, `--profile` and `SPROUTBOAT_API_URL`. `--api-url <url>` and `--api-url=<url>` now work on `deploy` and on every command that talks to a control plane (`login`, `logout`, `whoami`, `secrets`, `versions`, `rollback`, `tail`, `domains`, `delete`, the storage commands); the commands that talk to none (`init`, `check`, `types`, `dev`, `run`, `build`, `toolchain`, `profile`, `complete`) refuse it and say to use `--profile` or `SPROUTBOAT_API_URL`. Before this, `versions`, `rollback`, `tail`, `domains`, `delete` and the storage commands had no `--api-url` at all and went to the saved endpoint.
- **`init`'s help text and `SURFACE.md` now say it adds the `dev`, `deploy` and `check` scripts,** not just `dev` and `deploy`. Wording only.

## [0.53.1] - 2026-11-09

Built on `@sproutboat/runtime` 0.43.0, `@sproutboat/wire` 0.22.3 and `@sproutboat/toolchain` 0.24.2, unchanged from 0.53.0. No runtime or wire change, so there is no new compatibility date and no recompile.

### Changed

- **`init` adds `sproutboat` to the project's devDependencies and the `dev`, `deploy` and `check` scripts,** the way Cloudflare's templates do for Wrangler, so a project pins the CLI version that compiles it and `npm run deploy` works after `npm install`. The range is a caret on the running CLI's version. A missing `package.json` is created (`private`, version `0.0.0`); an existing one keeps its fields and indentation, a script with the same name is never overwritten (init prints a warning naming it), and a `sproutboat` already declared in any dependency section is left as is. An unreadable `package.json` stops init before any file is written. The next step it prints follows the project's package manager (a lockfile, then the launching tool, then npm), for example `cd hello && pnpm install && pnpm run dev` (`pnpm run`, because `pnpm deploy` is pnpm's own command).

## [0.53.0] - 2026-11-09

Built on `@sproutboat/runtime` 0.43.0, `@sproutboat/wire` 0.22.3 and `@sproutboat/toolchain` 0.24.2. The runtime change is the opt-in `SB_LOG=json` log below; without it nothing an app can observe changes, so there is no new compatibility date. Every app is recompiled on its next build, since the runtime prelude changed.

### Added

- **`sproutboat tail --file <log|->` follows a standalone binary's request and error records (#268).** Run the binary with `SB_LOG=json` (runtime 0.43.0 writes them) and `tail --file` prints the last 10 matching records, then new ones as they are written, in pretty lines or one JSON record per line (`--format json`). `--status`, `--method` and `--search` filter; `--lines` sets the snapshot size and `--no-follow` prints it and exits; `--file -` reads a pipe such as `journalctl -f -o cat`. An error follows its request's filters, and errors from background work always show. A missing file is waited for, a rotated or truncated file is reread from its start, a line over 64 KiB is skipped and counted, control characters are replaced before printing, and only known fields are written, so output stays bounded and parseable. It needs no login or network and ends with exit 0 on Ctrl-C. The existing control plane `tail` (live stream, `--format json`, filters, `--recent`, `--sprout`) is unchanged. See "Logs" in `docs/standalone.md`.
- **`sproutboat run` launches a standalone binary with its settings supplied at launch (#275).** `sproutboat run [project-dir] --env-file prod.env --port 80 --data-dir /var/lib/app` starts `dist/<name>` (or `--binary`) with an environment built from three layers, highest first: `--port` and `--data-dir`, the `--env-file` files (repeat the flag; a later file overrides an earlier one), then the inherited environment. Like `wrangler deploy`, it fails before the binary starts when a declared secret (the config's `secrets` plus `--require`) is unset or empty; `--check` validates and prints a summary without starting it. The summary names each secret and the layer it came from, never a value, nothing is written to disk, and the binary and its artifact metadata are untouched, so the identical binary moves between development and production. SIGINT, SIGTERM and SIGHUP are passed to the binary and its exit status is returned. `examples/vars-secrets` walks through it.

### Changed

- **`init` scaffolds the Workers-style handler.** New projects get compatibility date `2026-09-28` and `fetch(request, env, ctx)`, so `env` and `ctx` are available without a date bump. Existing `sproutboat.jsonc` files are never rewritten, and projects on older dates keep their behavior.
- **`sproutboat dev` takes local secrets the way Wrangler does (#275).** `.dev.vars` or the `.env` files, never both (a warning names the ignored ones); `--env <name>` selects `.dev.vars.<name>` and the `.env.<name>` files; the `.env` files layer `.env.<name>.local`, `.env.local`, `.env.<name>`, `.env`; `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false` turns them off; `--env-file <file>` (repeatable, later overrides earlier) replaces the default set. The process environment is not passed to the app, except for declared secret names when `CLOUDFLARE_INCLUDE_PROCESS_ENV=true` and no `.dev.vars` is in use, and files win over it. A declared secret with no value is a warning and `dev` still starts. Files use dotenv syntax; a line that is not an assignment is skipped with a `file:line` warning that never repeats the line.
- **`.dev.vars` is now parsed with dotenv syntax.** It used to be a simpler format. The differences that can matter: an unquoted value ends at a `#` (it used to keep it), quotes may be single, double or backtick, double quotes expand `\n`, and the last of a repeated name wins. A line that is not an assignment is skipped with a warning instead of silently.
- **`docs/standalone.md` no longer lists `<data>/secrets.json`**: a standalone binary has only ever read secrets from the environment.

### Fixed

- **The native conformance harnesses no longer hang on a stalled response (#276).** The broker and standalone kitchen-sink harnesses and the small-example smoke runner give every HTTP and raw-socket request a deadline (`SB_HARNESS_REQUEST_TIMEOUT_MS`, default 30 s) that covers the whole body, and bound readiness (`SB_HARNESS_READY_TIMEOUT_MS`) and compilation (`SB_HARNESS_BUILD_TIMEOUT_MS`) separately, so a slow build cannot look like a hung handler. A timeout, or a child that exits during a request, reports the step, backend, runtime and toolchain versions and the child's recent stderr with secret values removed. Only the run's own children are stopped and its temp dir removed, on failure and on SIGINT or SIGTERM. Fault-injection tests cover a server that never completes a body and a child that exits mid-request. This is repository tooling; the shipped CLI does not change.

## [0.52.1] - 2026-11-08

Built on `@sproutboat/toolchain` 0.24.2, `@sproutboat/runtime` 0.42.2 and `@sproutboat/wire` 0.22.2. The compiler output changes (four Porffor alpha 22 miscompile fixes in the toolchain), so every app is recompiled on its next build. Nothing else an app can observe changes, so there is no new compatibility date.

### Fixed

- **Four Porffor alpha 22 miscompiles are fixed** (toolchain 0.24.2), found with postgres.js and drizzle-orm. A method call on a receiver of unknown type evaluated its arguments in C's unspecified order, so `buf.toString("utf8", i, i += n)` returned `""`. A class declaration that is assigned to, such as TypeScript's `(SQL || (SQL = {}))` namespace merge, never stored the class in its binding and died with "Cannot get property of null". The right operand of `||`, `&&` and `??` retyped a local at compile time as if it always ran, so the same pattern inside a function still failed. `new Date(s)` returned NaN for `+HH` and `+HHmm` offsets such as Postgres' `2026-11-08 14:48:19.097+00`; they now parse, together with `+HH:mm`.
- **A warm standalone build no longer recompiles every C unit.** The alpha 22 build cleared the units directory, object cache included, before each render, so every build paid the full C compile (about 13 s for hello on an M1). It now clears only the previous render and keeps `obj/`; a unit whose text and flags are unchanged is not compiled again.
- **`build --standalone --target host` uses the compile cache.** An unchanged host build returns in about 0.2 s (was about 39 s for hello). The key includes the host compiler's name and `--version` banner. Dev builds still bypass it.

## [0.52.0] - 2026-11-06

Built on `@sproutboat/toolchain` 0.24.1, `@sproutboat/runtime` 0.42.2 and `@sproutboat/wire` 0.22.2. The compiler changes, so every app is recompiled on its next build. Nothing an app can observe changes apart from the two fixes below, so there is no new compatibility date.

### Changed

- **Standalone binaries and deploys now build with Porffor alpha 22** (was alpha 19). Binaries are about 5% smaller (hello 6.58 to 6.27 MB, stress 6.62 to 6.30 MB, linux-x64). Apps using jose, yaml, supabase-js and Neon (HTTP, and `Pool` over WebSocket) are checked route by route and give the same results as on alpha 19 and on Bun. Measured against alpha 19 on the same box: idle memory is 3 to 7% lower, requests per second are 5 to 15% lower, p50 latency is 3 to 8% higher, and p95 is up to about 30% (5 to 8 µs) higher on a request-heavy app. The module is composed the way sproutd's workers are, so no Node runtime module is linked, and it is served by the same uWebSockets server as before (WebSockets, streaming, graceful restart). LTO is on for optimized builds.
- **Fallback:** `SPROUTBOAT_PORFFOR_CHANNEL=alpha-19` builds with the previous alpha 19 compiler for this release only; it will be removed in the next one. The compile cache is keyed by channel, so switching back and forth does not reuse the wrong binary. The artifact manifest and `sproutboat versions view` now report the Porffor release a build actually used (`alpha-22 (a081ebd)`).
- **`build --standalone --with-restore` stays on alpha 19 for now.** Its offline `ltx-restore` command is built against alpha 19's native C API, which alpha 22 does not provide yet, so such a build uses the alpha 19 compiler. Setting `SPROUTBOAT_PORFFOR_CHANNEL=alpha-22` together with `--with-restore` is an error, not a link failure.

### Fixed

- **A `Uint8Array` or `ArrayBuffer` response body is sent with its real length.** On the alpha 22 server the bridge read the length from the buffer's flags word, so such a response went out with `Content-Length: 2147483647`. Found while qualifying alpha 22. No release ever shipped it, since alpha 19 was the default until now.
- **Neon's `Pool` over WebSocket no longer hangs.** Alpha 22 linked its Node runtime's `process`, `setImmediate`, `clearImmediate` and `global` for any app that named them. pg-pool then queued on `process.nextTick`, and a standalone binary never drains that queue. These four names are now absent, as on alpha 19, so libraries no longer take their Node code paths.

## [0.51.1] - 2026-11-05

Built on `@sproutboat/runtime` 0.42.2, `@sproutboat/toolchain` 0.23.1 and `@sproutboat/wire` 0.22.2. Nothing an app can observe changes except latency, the refused address ranges below and the `startTls()` write order, so there is no new compatibility date.

### Fixed

- **Bytes written right after `socket.startTls()` no longer go out unencrypted.** On a `connect()` socket, the I/O thread took the start-TLS request and the app's queued writes in the same pass, and flushed all of them in plaintext before switching to TLS. Any write queued before the thread picked up the upgrade could leave in the clear. Only the bytes written before `startTls()` now go out in plaintext. Everything after waits until the TLS engine owns the socket, and new writes on the old plaintext socket reject, as in workerd. A failed plaintext flush is now a connection error. The egress tunnel also no longer stays paused on the discarded plain socket after an upgrade under backpressure.

- The BearSSL source ships in the package (`vendor/bearssl`, 867 KB) and is read first, hash-verified, so builds no longer depend on bearssl.org being up. bearssl.org stays as the fallback, with bounded retry on 5xx. Every source, vendored or downloaded, is checked against the pinned sha256, so a bad file cannot change what gets built.
- **A malformed `connect()` tunnel opening frame no longer ends the egress process.** A `tcp.open` head whose JSON did not parse used to throw out of the egress service's socket handler before the token was checked, which took egress down for every app. It now gets an `expected tcp.open` error frame and only that connection closes; the broker answers it as a bad request, and a refused head stops buffering whatever the client keeps sending.

### Changed

- **`fetch()` and `connect()` refuse more reserved address space** that carries no public service: AS112 and the old IPv4 anycast blocks (`192.31.196.0/24`, `192.52.193.0/24`, `192.88.99.0/24`, `192.175.48.0/24`), SIIT (`::ffff:0:0:0/96`), IETF protocol assignments including Teredo (`2001::/23`), `3fff::/20` and SRv6 (`5f00::/16`). This applies to the broker, the egress service and a standalone binary alike, and `SB_EGRESS_ALLOW` still overrides it.

### Performance

- **Outbound TCP sockets set `TCP_NODELAY`.** Nagle's algorithm and the peer's delayed ACK stalled every fresh HTTPS `fetch()` by about 44 ms on Linux, because each small TLS handshake flight waited for an ACK; a fresh fetch now takes about 1.4 ms. This covers `fetch()`, outbound WebSockets and `connect()` on a standalone binary, including sockets handed over by `SB_EGRESS_FD`, and the egress tunnel's connections to origins.

## [0.51.0] - 2026-11-03

Built on `@sproutboat/runtime` 0.42.0, `@sproutboat/toolchain` 0.23.0 and `@sproutboat/wire` 0.22.0. The change below starts at a new compatibility date; earlier dates answer as before.

### Added

- **`connect()` from `cloudflare:sockets` from `2026-11-17`**: TCP sockets with `readable`, `writable`, `opened`, `closed`, `close()` and `startTls()`, on a standalone binary, under `sproutboat dev` and on a platform deploy. The same unmodified Postgres (`pg`, `postgres`) and Redis driver code that runs on workerd runs here, with no differences from workerd in the driver suites. Outbound policy is the one `fetch()` uses. Before the date, importing `cloudflare:sockets` fails the build with `cloudflare:sockets needs compatibility_date 2026-11-17 or later`.
- **From the same date a driver bundles as it does for workerd**: the `workerd` export condition (`pg-cloudflare`, `postgres/cf`), a bundled `Buffer`, `process` and `global`, and shims for `net`, `tls`, `dns`, `fs` and `crypto` so the Node branch of a driver names `cloudflare:sockets` instead of failing the build. A named function expression that shadows a global builtin function is renamed, which sproutd admission needs.

## [0.50.0] - 2026-11-02

Built on `@sproutboat/runtime` 0.41.0, `@sproutboat/toolchain` 0.22.0 and `@sproutboat/wire` 0.21.4. Each change below that an existing app could observe starts at a new compatibility date; earlier dates answer as before.

### Added

- **`fetch()` on a standalone binary runs off the event loop from `2026-11-16`**: 20 concurrent fetches to a 100 ms endpoint take about
  105 ms instead of 2,040 ms, and other requests keep being served meanwhile. Requests now interleave across `await fetch()`, as in workerd,
  which is why it starts at a new date; earlier dates answer as before.

### Changed

- **Secrets from the environment decode as UTF-8 from `2026-11-07`** on a standalone binary. Before, the handler got the environment's bytes one char per byte, so `é` arrived as `Ã©`.

### Performance

- **ES256 (ECDSA P-256) in `crypto.subtle` signs 2.2x and verifies 3.1x faster** (macOS arm64, standalone and broker: 2,563 to 5,621 signs and 1,318 to 4,050 verifies per second). BearSSL is pinned to master commit `7bea48e` instead of 0.6 (source: the bearssl.org gitweb snapshot, sha256 `ed397832…`) and the runtime selects its 64-bit P-256 code (`ec_p256_m64`) where the target has a 128-bit multiply, which includes both Linux targets. Results are unchanged, so there is no new compatibility date; every other primitive is as before.

## [0.49.0] - 2026-10-31

Built on `@sproutboat/runtime` 0.39.0, `@sproutboat/toolchain` 0.22.0 and `@sproutboat/wire` 0.21.2. Nothing an app can observe changes, so there is no new compatibility date.

### Added

- **A standalone binary restarts without dropping a request.** The listening socket is never closed by a restart: under systemd socket activation the binary serves on the socket it is given (`LISTEN_FDS`), and `kill -USR2` starts the binary now on disk as a child that inherits the socket and then drains. `SIGTERM` and `SIGINT` drain too (stop accepting, `Connection: close`, exit when idle). Tuned by `SB_DRAIN_SECONDS`, `SB_DRAIN_QUIET_MS` and `SB_EXEC_PATH`. On a 2-core box, 200 swaps under load by either route served over 100,000 requests each with none failed; the old recipe reset 134 of 283,966.
- **`build --standalone --target linux-arm64`**, and `--target linux-x64` as a name for the default, build a static musl binary for an aarch64 box from any machine. uSockets, SQLite and BearSSL are built for the target and cached.
- **`build --standalone --deploy-files`** writes a `FROM scratch` Dockerfile (6.5 MB image), a systemd socket and service, a `fly.toml` and one-command `deploy-vps.sh` and `deploy-fly.sh` scripts beside the binary.

### Changed

- The standalone docs say that several copies behind `SO_REUSEPORT` need `SB_SQLITE_EXCLUSIVE=0`, and cover restarting, targets, containers and Fly.io.

### CI

- The macOS runners moved from `macos-14` to `macos-15` ahead of the macOS 14 retirement.

## [0.48.1] - 2026-10-31

Same packages as 0.48.0 (`@sproutboat/runtime` 0.39.0, `@sproutboat/toolchain` 0.21.3, `@sproutboat/wire` 0.21.2). The v0.48.0 tag
published the four platform packages but not `sproutboat` itself, because the release job's test run timed out; 0.48.1 publishes all
five at one version.

### Fixed

- **The release test run no longer times out**: the native restore test builds two standalone binaries cold, which took 476 s on CI at
  0.47.0 and over 600 s at 0.48.0 as the prelude grew; its limit is now 1,200 s.

## [0.48.0] - 2026-10-30

Built on `@sproutboat/runtime` 0.39.0, `@sproutboat/toolchain` 0.21.3 and `@sproutboat/wire` 0.21.2. Each change below that an
existing app could observe starts at a new compatibility date; earlier dates answer as before.

### Added

- **Database clients that need only `fetch` or WebSocket build and run unmodified from `2026-11-15`** (`@libsql/client`,
  `@neondatabase/serverless`, `@supabase/supabase-js`, `@upstash/redis`, `@planetscale/database`; 113 of 117 comparisons with workerd
  match, the rest being the wording of a network error). The build check for Node, Bun and Deno globals skips a use behind a
  `typeof` test, a global the bundle declares itself, and mentions in strings and comments; `Error.captureStackTrace` exists.

### Fixed

- **`fetch()` on a standalone binary returns a promise from `2026-10-22`**, so `fetch(url).then(...)` works and a refused request
  rejects.
- **A fetched 204, 205 or 304 response** no longer throws "Response with null body status cannot have body".
- **A `Uint8Array` subclass that redefines a builtin method** (a `Buffer` polyfill's `toString("hex")`) reaches its own method.
- **A collector crash (SIGBUS)** when an object grew (toolchain 0.21.3).

## [0.47.0] - 2026-10-30

Built on `@sproutboat/runtime` 0.38.0, `@sproutboat/toolchain` 0.21.1 and `@sproutboat/wire` 0.21.1.

### Added

- **`crypto.subtle` like workerd from `2026-11-06`**: RSASSA-PKCS1-v1_5, RSA-PSS, RSA-OAEP, ECDSA (P-256, P-384, P-521), ECDH,
  Ed25519 (and `NODE-ED25519`), X25519, AES-GCM, AES-CBC, AES-CTR and AES-KW, PBKDF2 and HKDF for every hash, `generateKey`,
  `importKey` and `exportKey` in raw, spki, pkcs8 and jwk, `deriveBits`, `deriveKey`, `wrapKey`, `unwrapKey` and
  `crypto.DigestStream`, with workerd's DOMException error names. Earlier dates answer as before. The primitives are
  BearSSL's and Monocypher's, and standalone and broker builds both carry them.

### Changed

- **A build whose handler never names `subtle`, `DigestStream` or `CryptoKey` carries none of the crypto code** (its generated
  program is unchanged); a broker build whose handler does use `crypto.subtle` links the cached BearSSL library for it.

## [0.46.0] - 2026-10-30

Built on `@sproutboat/runtime` 0.37.1, `@sproutboat/toolchain` 0.21.1 and
`@sproutboat/wire` 0.21.0. Each change below that an existing app could observe starts at a new
compatibility date; earlier dates answer as before.

### Added

- **D1 like workerd from `2026-11-03`**: a PRAGMA outside D1's allow-list fails with `not authorized`,
  and `exec()` errors and empty statements follow workerd.
- **Durable Objects like workerd from `2026-11-04`**: `alarm(alarmInfo)` with `{ retryCount, isRetry }`,
  multi-statement `sql.exec()`, `ctx.storage.kv`, `ctx.abort()`, `ctx.props`, transactions on one object
  that run one after another, a transaction that refuses use after `rollback()` or commit, structured
  clone that keeps shared and circular references, and the argument checks of `get`, `put`, `list` and
  `setAlarm`.
- **Queues like workerd from `2026-11-05`**: the v8 content type keeps shared and circular references, holes
  and invalid dates, message fields are read-only, `send()` and `sendBatch()` check their arguments, and a
  delivery with non-ASCII text reaches the consumer as UTF-8 instead of mojibake.
- **`DOMException` is a constructible global**, and abort and timeout reasons are instances of it.
- **`TextDecoder` decodes UTF-16LE, UTF-16BE and windows-1252**; `Blob.prototype.stream()` exists; a
  constructed `Response` has `url` "" and `redirected` false.

### Fixed

- **`crypto.getRandomValues` fills every byte** of a wider view (a `Uint32Array` came back below 256).
- **A collector crash (SIGBUS)**: a minor collection scanned the entries block an array left behind when it
  grew, and marked blocks that had been freed and reused. A request that rejects more promises than
  Promise's pending list has room for could end the process some hundreds of requests later.

## [0.45.0] - 2026-10-29

### Added

- **`sproutboat tail` is a live tail.** It streams the app's request events, `console.*` output and uncaught
  exceptions from the control plane (`GET /api/projects/<name>/tail`, Server-Sent Events) in the shape of a
  Workers tail event. Pretty colored lines by default, one JSON event per line with `--format json`. Server-side
  filters: `--status ok|error|<code>|5xx`, `--method GET,POST`, `--sampling-rate 0.1`, `--search <text>`,
  `--outcome <name>`. It reconnects when the server's ten minute cap closes the stream, reports dropped events on
  stderr, and exits 0 on Ctrl-C. Console lines are separate events, not attached to a request (the runtime does not
  tag them with a request id).

### Changed

- **`sproutboat tail` with no flags no longer prints and exits.** The old dump of the last 100 request records is
  `sproutboat tail --recent`; `--sprout` is unchanged. Live tail needs a control plane newer than v0.12.0; against
  an older one the command says so and points at `--recent`.

## [0.44.0] - 2026-10-29

Built on `@sproutboat/runtime` 0.36.0, `@sproutboat/toolchain` 0.21.0 and
`@sproutboat/wire` 0.20.4.

### Added

- **`AsyncLocalStorage`** from `node:async_hooks`, as Workers has it: `run`, `exit`, `getStore` and the static
  `snapshot`. `enterWith` and `disable` throw, as there. The store follows a request across awaits,
  microtasks, timers, intervals, async `fetch`, WebSocket callbacks and `ctx.waitUntil`, and requests
  interleaved in one process never see each other's. The static `bind` is not provided: Porffor compiles a
  `.bind(` call on a function value to `Function.prototype.bind`, so use `snapshot()`. The import used to
  build and then throw "not a constructor" when the app ran, so there is no compatibility date for it. Cost: a
  promise reaction is 56 bytes instead of 40.

### Changed

- **`x-sb-cpu-ms` is per request when requests interleave in one process.** A request is charged the thread
  CPU time of the slices in which it ran, not the process delta across its handler, so a request is no longer
  charged for its neighbours' work. From compatibility date `2026-11-02` an async handler is stamped too
  (logs show it as `cpuMs`); earlier dates still send no stamp for an async handler. A synchronous
  handler's stamp is thread time, which leaves out the egress threads.

## [0.43.0] - 2026-10-29

Built on `@sproutboat/runtime` 0.35.0, `@sproutboat/toolchain` 0.20.1 and
`@sproutboat/wire` 0.20.3.

### Fixed

- **A collection no longer frees the entries block of Promise's pending-rejections array.** In a long-running
  native process (a standalone binary, or a worker under sproutd), the first rejections that grew that array
  past its static capacity moved its entries to the heap, and the collector then skipped the whole array as
  malformed. Every collection freed the block, and the next rejection wrote into memory that now belonged to
  another object: a string or an array of a request suspended at an `await` could change silently. A
  standalone binary showed it in about 1 fresh process in 5 under interleaved requests, with no failure
  reported anywhere. Rebuild standalone binaries to pick up the fix.

## [0.42.0] - 2026-10-28

Built on `@sproutboat/runtime` 0.35.0, `@sproutboat/toolchain` 0.20.0 and
`@sproutboat/wire` 0.20.3.

### Changed

- **A standalone binary opens its SQLite databases in EXCLUSIVE locking mode by default.** The lock is
  taken once and held, so a transaction no longer takes and releases file locks around itself (about two
  `fcntl` calls per request), and the WAL index lives in memory instead of a `-shm` file. The page cache
  stays at 2 MB; `SB_SQLITE_CACHE_MB=<n>` (1 to 4096) sizes it. **While the binary runs, no other process can
  open its databases:** the `sqlite3` shell, `sproutboat kv|d1 --local --data-dir` and several copies behind
  `SO_REUSEPORT` are locked out. Set `SB_SQLITE_EXCLUSIVE=0` to keep shared locking. Databases under LTX
  replication are never exclusive. sproutd and the broker are unchanged.

### Performance

- **A request's fixed cost drops its text round trips, regular expressions and repeated lookups**: the CPU
  stamp and the streamed-body probe return numbers, `Headers` checks names and values in C, the ingress
  header reads scan the stored names, and an empty `waitUntil` list creates no coroutine.
- **A strict D1 query in a standalone binary takes a direct lane**, with no statement closures, no regular
  expression for the transaction check and a result header built as JS values instead of JSON text.
- **No 88 KiB `mmap` and `munmap` for every statement that builds a temporary table** (`INSERT ...
  RETURNING`, sorts). On the API-challenge create endpoint that is about 930 to 700 us of CPU per request.
- **A response's plain-ASCII header names, header values and body are written straight from the heap**
  instead of through a `malloc`ed copy (standalone binaries).

## [0.41.0] - 2026-10-28

Built on `@sproutboat/runtime` 0.34.5, `@sproutboat/toolchain` 0.19.5 and
`@sproutboat/wire` 0.20.2.

### Performance

- **`JSON.stringify` returns an 8-bit string when it can**, and skips the zeroed buffer for a plain string.
  The feed endpoint of the API-challenge app goes from about 475 to 415 us of CPU per request.
- **A strict D1 row's text goes into one arena**, and ASCII text becomes a JS string in one copy
  (standalone binaries). The feed endpoint gains about 16 us per request.
- **The client address is folded once per distinct address**, not on every request.
  About 1.5% of a request.
- Together, on the API-challenge mix on one pinned x86 core, the stack holds 3,200 req/s or more at the bar
  (p95 under 500 ms, p99 under 1 s, errors under 1%) where the previous release held 2,800.

## [0.40.0] - 2026-10-28

Built on `@sproutboat/runtime` 0.34.4, `@sproutboat/toolchain` 0.19.4 and
`@sproutboat/wire` 0.20.2.

### Performance

- **A standalone binary collects garbage every 8 requests**, and once it has been quiet for about 50 ms,
  instead of after every response. On the API-challenge mix at 900 req/s the CPU per request goes from about
  550 to about 470 us, and the feed endpoint from 940 to 750 us, for about 2 MiB more resident memory.
  `SB_GC_EVERY=<n>` sets the interval (`1` restores a collection after each request). A request that needs
  more heap than is free still collects when it allocates. sproutd's collector and density are untouched.
- **JWT verification costs less CPU.** `atob` decodes in C for the usual input and falls back to the
  existing code for everything else, `TextEncoder.encode` sizes and fills the array in two C passes, the
  `ArrayBuffer` returned by `crypto.subtle.sign` and `digest` is copied with one `memcpy`, and the
  constant-time compare behind `verify` runs in C. A typical `authenticate()` goes from 21.5 to 7 us on an
  M-series host. What throws, and what it throws, is unchanged.

## [0.39.0] - 2026-10-27

Built on `@sproutboat/runtime` 0.34.3, `@sproutboat/toolchain` 0.19.3 and
`@sproutboat/wire` 0.20.2.

### Performance

- **D1 queries cost less CPU in standalone builds.** A D1 call no longer goes through `JSON.stringify` and
  `JSON.parse` on both sides of the in-process dispatch, and from compatibility date 2026-10-24 the rows of a
  strict D1 result are built as JS arrays in C straight from the SQLite cells instead of being written as JSON
  and parsed again. Same results and error messages.
- **`atob` is faster.** Each character is looked up in a 128-entry table, and the same pass validates, so a JWT
  check (three base64url decodes) costs less. Same output and same `InvalidCharacterError` cases.
- **`JSON.stringify` of strings is faster.** Each character is read straight from the string and stored when it
  needs no escape. The output is byte-identical.

## [0.38.0] - 2026-10-27

Built on `@sproutboat/runtime` 0.34.2, `@sproutboat/toolchain` 0.19.2 and
`@sproutboat/wire` 0.20.2.

### Performance

- **A request costs about a quarter of the CPU it did.** Most of it was one thing: Porffor's `globalThis`
  rebuilt the whole global object (one write per top-level binding) on every read, and a plain request
  made about eleven reads. A read of `globalThis` now rewrites only the bindings that changed, the
  runtime's own request path reads no `globalThis` at all, the client IP and trusted-proxy headers are
  read once per process, and `x-sb-cpu-ms` is added to your Response instead of building a second one.
  Measured on one pinned x86 core, a 404 from a standalone binary went from 319 to 89 microseconds of CPU
  per request when saturated (3,100 to 11,000 requests per second on that core); a small JSON 200 from
  322 to 78. `globalThis.x` in your own code is cheap too: 20,000 reads with 600 top-level functions took
  9.3 s before and a few milliseconds now. Nothing in the responses changes.

## [0.37.0] - 2026-10-27

Built on `@sproutboat/runtime` 0.34.1, `@sproutboat/toolchain` 0.19.1 and
`@sproutboat/wire` 0.20.2.

### Fixed

- **A failed binding call you do not await no longer ends the process.** An un-awaited
  `db.prepare("INSERT ...").run()` that broke a foreign key used to take the whole binary down, even
  with a `try` / `catch` around the call. As on Workers, an unhandled rejection is now logged
  (`Uncaught (in promise) ...`), fires `unhandledrejection` when the app has a listener
  (`addEventListener("unhandledrejection", ...)`), and the process and other requests keep going. An
  un-awaited `async function` that throws is reported the same way. At every compatibility date.

### Changed

- **Types for the Promise bindings.** `sproutboat types` gives D1 (from compatibility date 2026-10-24),
  KV (2026-10-25) and R2 (2026-10-26) bindings the Promise types (`D1DatabaseAsync`,
  `KVNamespaceAsync`, `R2BucketAsync`); earlier dates keep the synchronous ones.
- Docs, examples and type comments no longer say binding calls are synchronous at every date.

## [0.36.0] - 2026-10-26

Built on `@sproutboat/runtime` 0.34.0, `@sproutboat/toolchain` 0.19.0 and
`@sproutboat/wire` 0.20.2.

### Added

- **WebSockets everywhere, from compatibility date 2026-11-01.** Standalone executables and the
  platform carry the client end of a 101 response (before the date they answer 501), and the
  platform edge proxies the upgrade.
- **Outbound WebSockets, from 2026-11-01.** `new WebSocket(url, protocols)` and
  `fetch(url, { headers: { Upgrade: "websocket" } })` (the Response's `webSocket`, then
  `accept()`); returning that Response from a handler relays the client's socket to the upstream.
  `ws`, `wss`, `http` and `https` URLs. `sproutboat check` and `build` accept `WebSocket(` from
  that date and refuse it before. They run on standalone executables and sproutd; `sproutboat dev`
  and the platform (broker transport) reject `fetch` upgrades for now.
- **Hibernation on sproutd, from 2026-11-01.** A Durable Object's hibernatable socket no longer
  keeps its worker running: the worker is reaped while the socket idles, the auto-response is
  answered without waking it, and a message or close starts a worker that constructs the object
  again with `getWebSockets()` as it was.

### Changed

- `types/sproutboat.d.ts` and the README describe the above. The toolchain moves to 0.19.0, so
  compiled apps get a new fingerprint and rebuild once.

## [0.35.0] - 2026-10-26

Built on `@sproutboat/runtime` 0.33.0, `@sproutboat/toolchain` 0.18.0 and
`@sproutboat/wire` 0.20.1.

### Changed

- **Faster string building in compiled apps.** The toolchain moves to 0.18.0: `s += e;` in a
  loop on a local string appends in place instead of copying the whole string, `replace(regex, fn)`
  joins its pieces once, and `charCodeAt` and `JSON.parse` read characters directly. On sproutd's
  heavy set that is about 40% more requests per second, with regex-scan 7 ms instead of 35 ms.
  Compiled apps get a new fingerprint and rebuild once.

## [0.34.0] - 2026-10-26

Built on `@sproutboat/runtime` 0.33.0, `@sproutboat/toolchain` 0.17.0 and
`@sproutboat/wire` 0.20.1.

### Added

- **WebSockets from compatibility date 2026-10-30.** `WebSocketPair`, `WebSocket`
  (`accept`, `send`, `close`, listeners), `new Response(null, { status: 101, webSocket })`,
  `response.webSocket`, `WebSocketRequestResponsePair`, and the Durable Object hibernation API
  (`acceptWebSocket`, `getWebSockets`, `getTags`, auto-responses, attachments,
  `webSocketMessage` and `webSocketClose`). Behaviour follows workerd. Sockets reaching a client
  are carried by sproutd (B19); a standalone executable or the platform answers a 101 with 501
  for now, while a pair whose ends both stay in the worker (a Worker and its Durable Object)
  works everywhere. Outbound `new WebSocket(url)` is not supported yet.
- Streamed request bodies on sproutd (B19), from compatibility date 2026-10-27.

### Changed

- `types/sproutboat.d.ts` declares the WebSocket types and the hibernation handlers.
- The toolchain moves to 0.17.0, so compiled apps get a new fingerprint and rebuild once.

## [0.33.0] - 2026-10-25

Built on `@sproutboat/runtime` 0.32.0, `@sproutboat/wire` 0.20.0 and
`@sproutboat/config` 0.6.0.

### Added

- **Queue names and consumer settings.** A `queues` entry may be
  `{ "binding": "JOBS", "queue": "jobs", "max_batch_size": 10, "max_batch_timeout": 1,
  "max_retries": 3, "retry_delay": 0, "dead_letter_queue": "failed" }`. The settings
  are named as in wrangler's `queues.consumers`, and `id` is optional there. `batch.queue`
  is the queue's name. The build bakes the settings into `bindings.json` as `queueConfig`,
  and `deploy` pins a provisioned id into such an object. These apply at every compatibility
  date.
- **Queues like Cloudflare's from compatibility date 2026-10-31.**
  - `send()` and `sendBatch()` return Promises of the queue's backlog, and `metrics()` is new.
  - Bodies keep their content type (`json`, `text`, `bytes`, `v8`).
  - Arguments are checked with workerd's errors.
  - Messages carry `timestamp` as a Date of when they were sent, and `retry({ delaySeconds })`.
  - The first of `ack()` and `retry()` wins.
  - By default a retry is immediate, with at most 3 retries before the message is dropped or
    sent to the dead letter queue.
  - Queues conformance: 17/46 before, 41/46 after, standalone and through `sproutboat dev`.
    The other 5 cases follow Cloudflare's documented behaviour where miniflare differs: real
    backlog metrics, and first call wins.

### Changed

- `types/sproutboat.d.ts`: the Queues types follow Workers (`QueueSendResult`,
  `QueueMetrics`, readonly message fields, `metadata`, retry options).

## [0.32.0] - 2026-10-25

Built on `@sproutboat/runtime` 0.31.0, `@sproutboat/toolchain` 0.16.1 and
`@sproutboat/wire` 0.19.1.

### Added

- **Cron-only and queue-only Workers.** A Worker may export only `scheduled()`
  or `queue()`, with no `fetch()`, as on workerd. Cloudflare's `cron-trigger`
  and `multiple-cron-triggers` examples used to be refused at build. An HTTP
  request to such a Worker answers 500 and logs workerd's "Handler does not
  export a fetch() function.".
- Queue consumers and `scheduled()` may be `WorkerEntrypoint` methods.
- Apps built for sproutd get their crons, queue messages and Durable Object
  alarms delivered by the daemon, which starts an app that was shut down while
  idle (sproutd B22). Standalone executables and the platform keep their own
  timers.

### Fixed

- A standalone executable whose only binding-like setting is `triggers.crons`
  now runs its crons. Before, they started only when some other binding existed.
- In standalone executables, `scheduled()` gets `env` from compatibility date
  `2026-09-28`, as on the platform. A throw in it is logged instead of being
  left unhandled.

### Performance

- Smaller idle sprouts: once a sprout goes quiet, the idle collection returns
  all of its freed heap to the OS, not only runs of 256 KiB or more. Compiled
  apps get a new toolchain fingerprint, so they rebuild once.
- Faster allocation-heavy handlers: a collection after a request keeps 16 MiB
  of heap above its top, as plain Porffor does, instead of unmapping it. The
  idle collection still trims it. On othello, `regex-scan` took about 3,600 page
  faults and 17 ms more per request before this.

## [0.31.0] - 2026-10-23

Built on `@sproutboat/runtime` 0.30.0, `@sproutboat/toolchain` 0.15.0 and
`@sproutboat/wire` 0.19.0.

### Added

- More of Durable Objects like workerd, from compatibility date `2026-10-29`:
  - **RPC on stubs.** In a class that extends `DurableObject` from
    `cloudflare:workers`, `await stub.method(args)` calls the method through
    the object's input gate.
    - Arguments and results are copied as structured clone does, so Date, Map,
      BigInt, `Uint8Array` and the like keep their type.
    - A function argument becomes a callback.
    - A getter is read with `await stub.prop`.
    - A throw rejects the caller with the same error.
  - **Ids are 64 hex digits** and have `equals()` and `name`. `idFromString`
    rejects malformed ids and ids from another namespace.
  - `namespace.getByName(name)`, `namespace.jurisdiction()`, and `stub.id` and
    `stub.name`.
  - **`ctx.storage.sql`**: each object has its own SQLite database.
    - `exec()` returns cursors with `toArray()`, `one()`, `raw()` and iteration.
    - `storage.transactionSync()` and `sql.databaseSize` are available.
    - Foreign keys are enforced.
    - `BEGIN` and `SAVEPOINT` are refused, as on Workers.
- On the sproutd Durable Objects suite, these bring do.js from 67 to 93 of 105
  and do-rpc.js from 1 to 17 of 17.

### Changed

- From `2026-10-29`, an exception thrown inside a Durable Object rejects
  `stub.fetch()` with that error, as on Workers. It used to come back as a 500
  response.
- Moving an app to `2026-10-29` keeps its Durable Object data. Storage and
  alarms of objects created with `idFromName` before that date move to the new
  64-hex ids on first use. `idFromString` still accepts the `name:` and `uid:`
  ids that earlier dates gave out.

## [0.30.0] - 2026-10-23

Built on `@sproutboat/runtime` 0.29.1, `@sproutboat/toolchain` 0.15.0 and
`@sproutboat/wire` 0.18.0.

### Fixed

- Queues lost data in standalone executables. `sendBatch()` stored every
  message body as the text `"[object Object]"`, and a consumer whose `queue()`
  threw had its whole batch acked. Now the bodies arrive intact, and a throw
  retries every message the consumer had not acked or retried, as on Workers.
  `send()` and `sendBatch()` also honour `delaySeconds` there. These fixes
  apply at every compatibility date.

### Added

- Durable Objects like workerd from compatibility date `2026-10-28`:
  - An input gate: while a storage read is in flight, no other request or alarm
    enters the object, so read-then-write updates are no longer lost under
    concurrency. Ten concurrent increments used to end at 1.
  - Storage methods return Promises, and `transaction()` and `sync()` are
    available.
  - Values keep their type: Date, Map, Set, RegExp, BigInt, `Uint8Array`,
    `DataView`, `ArrayBuffer` and more. Other typed arrays throw a DataCloneError
    in `put()`, for now: store their bytes in a `Uint8Array`.
    `put(key, undefined)` throws, as on Workers.
  - `list()` takes `start`, `startAfter`, `end` and `reverse`.
  - `deleteAll()` also removes the alarm.
  Earlier dates keep synchronous JSON storage.
- From `2026-10-28`, `sendBatch(messages, { delaySeconds })` delays the whole
  batch.

### Changed

- A Durable Object `list({ prefix })` matches the prefix exactly at every date.
  `_` and `%` were wildcards, and case was ignored.

## [0.29.0] - 2026-10-23

Built on `@sproutboat/runtime` 0.28.0, `@sproutboat/toolchain` 0.15.0 and
`@sproutboat/wire` 0.17.0.

### Added

- Offline restore of a captured D1 database, inside the app's own executable.
  `sproutboat build --standalone --with-restore` adds an `ltx-restore` command:
  `./my-app ltx-restore --generation DIR --output NEW_DB [--txid N]` rebuilds a
  SQLite database from one generation of LTX files written by native capture.
  The target needs no Node, Bun or SQLite CLI. The restore checks every
  checksum and TXID in the chain, then runs SQLite's integrity check on the
  result. It refuses to run while capture is still writing, and never
  overwrites an existing file or touches the destination's `-wal`/`-shm`
  sidecars. On success it prints the TXID, checksum and size as JSON. See
  `docs/native-ltx-restore.md`.
- The restore code is compiled separately from the app and runs before any app
  code starts. Builds without `--with-restore` are unchanged, and there an
  `ltx-restore` argument does nothing.

## [0.28.0] - 2026-10-23

Built on `@sproutboat/runtime` 0.28.0, `@sproutboat/toolchain` 0.14.0 and
`@sproutboat/wire` 0.17.0.

### Added

- Request bodies stream from compatibility date `2026-10-27`, as in Workers.
  The handler runs as soon as a request's headers arrive, and `request.body`
  hands out the bytes as they come in. The server pauses the connection while
  more than 1 MiB waits unread, so a 128 MiB upload read through the stream
  peaks at 38 MiB. `text()`, `json()`, `arrayBuffer()` and `bytes()` still read
  the whole body (as Promises). New example: `examples/upload`.
- From the same date `SB_REQUEST_BODY_MAX` defaults to 100 MiB (it stays 1 MiB
  before it, where the body is held whole). A larger `Content-Length` gets
  `413 Payload Too Large` before the handler runs.
- On the platform, `fetch()` and service bindings send a `ReadableStream`
  request body as it is read, instead of reading it to the end first. A
  streamed body can't follow a 307 or 308 redirect, as in Workers.

Earlier dates are unchanged: the handler gets the whole body, and
`request.text()` answers at once.

## [0.27.0] - 2026-10-22

Built on `@sproutboat/runtime` 0.27.1.

### Fixed

- Bodies of megabytes no longer take hundreds of megabytes of memory. Turning
  bytes into text and text into bytes made one string per character, so reading
  a 5 MiB R2 object with `text()` peaked at about 400 MiB, and R2 multipart
  uploads with real (5 MiB) parts ran sproutd's workers out of memory. On a
  standalone build, at 5 MiB: `put()` of a string 82 to 16 MiB, `get()` and
  `text()` 400 to 26 MiB, `request.text()` 402 to 24 MiB.
- R2 `uploadPart()` stores an `ArrayBuffer` or a typed array as its bytes, at
  every date. It stored the text `[object ArrayBuffer]`.
- From compatibility date `2026-10-26`, `uploadPart()` takes what `put()` takes
  (a `ReadableStream` or a `Blob` too) and stores text as UTF-8, as in Workers.

## [0.26.0] - 2026-10-22

Built on `@sproutboat/runtime` 0.27.0 and `@sproutboat/wire` 0.16.0.

### Changed

- R2 behaves as in Workers from compatibility date `2026-10-26`:
  - `get`, `put`, `head`, `delete`, `list` and `createMultipartUpload` return
    Promises, and errors reject them.
  - An object's `etag` is the MD5 of its bytes, with `checksums.md5`. Objects
    written before keep their old etag.
  - Objects have `uploaded` as a `Date`, `version`, `storageClass`, `range` and
    `writeHttpMetadata(headers)`. A body has `body` (a `ReadableStream`),
    `bodyUsed`, `text()`, `json()`, `arrayBuffer()` and `blob()`.
  - `get(key, { range, onlyIf })` takes `{ offset, length }`, `{ suffix }` or a
    `Range` header, and `etagMatches`, `etagDoesNotMatch`, `uploadedBefore`,
    `uploadedAfter` or `If-*` headers. When the condition fails it returns the
    object without a body.
  - `put(key, value, { onlyIf, httpMetadata })` takes a `ReadableStream` or a
    `Blob`, and `httpMetadata` as `Headers`. When the condition fails it returns
    `null`.
  - `delete([keys])` deletes several keys.
  - `list({ prefix, limit, cursor, delimiter, include })` pages at up to 1,000
    entries, groups keys into `delimitedPrefixes`, and returns `httpMetadata` and
    `customMetadata` only when `include` asks for them.
  - A value of the wrong type and a key longer than 1,024 bytes fail with R2's
    errors.

  Apps with an earlier date keep the synchronous R2. Move `compatibility_date`
  to `2026-10-26` to opt in.

### Fixed

- An R2 `list()` prefix matches exactly, at every compatibility date. It used
  SQL `LIKE`, so it ignored case and read `_` and `%` as wildcards.

## [0.25.0] - 2026-10-22

Built on `@sproutboat/runtime` 0.26.0 and `@sproutboat/wire` 0.15.0.

### Changed

- KV behaves as in Workers from compatibility date `2026-10-25`:
  - `get`, `getWithMetadata`, `put`, `delete` and `list` return Promises, and
    errors reject them.
  - `get(key, type)` takes `"text"`, `"json"`, `"arrayBuffer"` and `"stream"`;
    `get([keys])` returns a `Map`.
  - `put()` takes strings, bytes and `ReadableStream`s, with `expiration`,
    `expirationTtl` and `metadata`; `getWithMetadata()` returns the metadata.
  - `list({ prefix, limit, cursor })` returns each key's `expiration` and
    `metadata`, `list_complete` and `cursor`, and pages at up to 1,000 keys.
  - Bad keys, values, expirations, metadata and limits fail with KV's own errors.

  Apps with an earlier date keep the synchronous KV. Move `compatibility_date`
  to `2026-10-25` to opt in.
- D1 behaves as in workerd from compatibility date `2026-10-24`:
  - every call except `bind()` returns a Promise, and errors reject it;
  - `meta` has D1's keys, `raw({ columnNames: true })` and `first("name")` work
    as in D1, and `withSession()` returns a session;
  - parameters, parameter counts and foreign keys are checked as in D1, and
    errors read `D1_ERROR: <message>: SQLITE_<CODE>`;
  - `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` and `RELEASE` are refused, and
    `exec()` runs line by line, all or nothing.

  Apps with an earlier date keep the synchronous D1.

### Added

- A storage quota for an app's data directory (KV, D1, R2, Durable Object
  storage, queues): `SB_STORAGE_MAX_BYTES`, 10 GiB by default. Past it, writes
  fail with an error that says so, and reads and deletes keep working. The size
  is measured at most once a second, so the write that crosses the limit is
  accepted. With LTX capture on, an over-quota D1 database refuses every write
  until the app is under its quota again.

### Fixed

- These apply at every date:
  - D1 bytes are no longer lost: a `Uint8Array`, `DataView` or `ArrayBuffer`
    parameter stored NULL in a standalone sprout, with every parameter after it.
  - A standalone sprout's D1 `batch()` is one transaction, as in D1.
  - `meta.changes` is 0 for a statement that only reads.
  - A KV `list()` prefix matches exactly. It used SQL `LIKE`, so `a_` also
    listed `ab`, and `a` also listed `AB`.
- The quota counts a D1 database's WAL file. While the app is over its quota,
  the runtime now checkpoints and truncates the WAL before measuring again, so
  `DELETE` then `VACUUM` is enough to get back under it.
- LTX capture starts when a worker's filesystem sandbox allows writes only
  under its own state directory: its scratch index file now lives in the
  database's replication spool, not the global temporary directory.

## [0.24.0] - 2026-10-22

### Changed

- `fetch(Request)`, `fetch(Request, init)` and `new Request(request, init)` behave
  as in workerd from compatibility date `2026-10-23` (`@sproutboat/runtime` 0.23.0,
  `@sproutboat/toolchain` 0.13.0). This covers outgoing `fetch()`, service
  bindings and Durable Object stubs.
  - The Request's method, headers, body, redirect mode and signal apply unless
    `init` replaces them.
  - A body can be used only once: sending or copying a used Request throws.
  - GET and HEAD refuse a body, and an incoming GET has `request.body === null`.
  - Unknown methods, `CONNECT` and `redirect: "error"` throw, as in workerd.
  - The headers of incoming requests, fetched responses and
    `Response.redirect()` are immutable. Copy them to change them.

  Apps with an earlier date keep the old behaviour. Move `compatibility_date` to
  `2026-10-23` to opt in.

### Fixed

- These apply at every date:
  - `Request.signal` exists, and `fetch()` aborts with a Request's signal.
  - A `ReadableStream` body in an outgoing `fetch()` is sent as its bytes. It
    used to go out as the text `[object ReadableStream]`.
  - `clone()` of a Request or Response with a stream body gives both copies
    the whole body.
  - A copy of an incoming request keeps its raw bytes.

### Added

- `examples/request`, built at `2026-10-23` and checked by `bun run examples`:
  forwarding an incoming request and the Request rules above.

## [0.23.0] - 2026-10-22

### Added

- Experimental local backup of a D1 database to LTX files, in standalone
  binaries (`@sproutboat/runtime` 0.22.0). It's off by default. To turn it on, set
  the compatibility date to `2026-10-22` or later, `SB_LTX_ENABLE=1`, and
  `SB_LTX_DATABASE=<binding>`. Every committed transaction is then written to a
  durable LTX file, and the app resumes from the last one after a restart.
  - Only one process may write to the database.
  - Files stay on local disk; uploading them is not part of this release.
  - See the runtime's `LTX_REPLICATION.md` for limits and recovery behaviour.

## [0.22.0] - 2026-10-22

### Added

- `sproutboat build --standalone --emit-only` writes
  `.sproutboat/porffor-units/linux-x86_64-embedded-release/sprout.generated.js`,
  byte for byte what a full standalone build compiles, prints its path and
  stops. It runs every check that can fail a build, but acquires no Zig,
  SQLite, BearSSL or Porffor and writes no binary, so it takes well under a
  second where a full build takes tens of seconds. Without `--standalone` it
  emits the broker-transport module the same way.

### Fixed

- The `d1`, `queue` and `analytics` examples read the request body with
  `await request.text()` rather than as `request.body`. From compatibility date
  `2026-10-21`, `request.body` is a `ReadableStream`, as in Workers, so
  `JSON.parse(request.body)` threw `SyntaxError: Unexpected token` and a D1
  example moved to a current date answered every POST with a 500. The new form
  works at every date. `bun run examples` now also builds the d1 example at
  `2026-10-22` (`d1@2026-10-22`), so an example that only works before that
  date fails the run.

### Changed

- `@sproutboat/toolchain` 0.12.1: heap-backed BigInts stay alive through
  conservative garbage collection, which fixes crashes and wrong checksums in
  BigInt-heavy code such as CRC64 and LTX encoding. `@sproutboat/wire` 0.14.1.

## [0.21.0] - 2026-10-21

### Changed

- Apps compile with Porffor Alpha 19 (`@sproutboat/toolchain` 0.12.0).
  Binaries are about 1.5% smaller, and build times are unchanged.
- Alpha 19 brings JavaScript closer to V8, and the changes apply at every
  compatibility date:
  - `Error.prototype.stack` is an accessor;
  - `instanceof` follows the spec, including `Symbol.hasInstance`;
  - sloppy-mode functions box a primitive `this`;
  - undeclared names are read from the global object;
  - using a `let`, `const` or class binding before its declaration throws.

### Fixed

- `JSON.parse` with a reviver now gives the reviver the right `context.source`
  when the input contains non-ASCII text.
- `Map.groupBy` works, and private class fields no longer show up as
  enumerable properties.

## [0.20.0] - 2026-10-21

### Added

- Workers RPC over service bindings. A target whose default export extends
  `WorkerEntrypoint` (from `cloudflare:workers`) exposes its methods:
  `await env.SERVICE.add(2, 3)` runs `add(2, 3)` on it and resolves to the result.
  - Arguments and results are copied as structured clone does (`Date`, binary data,
    `Map`, `Set`, `undefined`, `NaN`, `-0`).
  - An error the method throws rejects the call with the same class and message.
  - `cloudflare:workers` also provides `DurableObject`, `RpcTarget` and `env`.
- Compatibility date `2026-10-22` changes how `fetch()` and `env.SERVICE.fetch()`
  behave in a deployed app:
  - They return promises and no longer block. The app keeps serving other requests
    while a call is in flight, concurrent calls overlap, and a deployment can call
    itself through a binding.
  - Responses stream: the call resolves when the headers arrive, and `response.body`
    receives chunks as they come.
  - Redirects are followed as Fetch does (`redirect: "manual"` and `"error"` work).
  - A service-binding target that throws makes the caller throw the same error, and
    the target sees the URL its caller passed.

  Apps with an earlier `compatibility_date` keep getting a `Response` right away, as
  before. Move the date to `2026-10-22` and rebuild to opt in.
- `fetch()` and service bindings honour `init.signal`. Aborting stops the work
  downstream too.

### Fixed

- Every `Set-Cookie` header of a fetched response is kept, not just the last one.
- A fetched response without a `Content-Type` no longer gains `text/plain`.
- `atob()` and `btoa()` were wrong for strings from `JSON.parse` or `TextDecoder`;
  they are now correct for any string.
- A `fetch` or service call is no longer retried once the broker may have run it.

toolchain 0.11.0, runtime 0.21.1, wire 0.14.

## [0.19.0] - 2026-10-21

### Added

- From compatibility date `2026-10-21`, `Response.body` and `Request.body` are
  `ReadableStream`s for every body type, as in Fetch and workerd: `res.body.getReader()`,
  `res.body.pipeThrough(...)` and `new Response(upstream.body)` work on any response,
  including the incoming request. Apps with an earlier `compatibility_date` keep the raw
  body (`JSON.parse(request.body)`, as the examples do); move the date and rebuild to opt in.

### Fixed

- `env.BUCKET.put(key, request.body)`, `env.KV.put(key, request.body)` and
  `fetch(url, { body: request.body })` take the request body, stream or not.
- A non-ASCII request body is no longer UTF-8 encoded twice by `arrayBuffer()`,
  `blob()` or KV `put` (`é` arrived as `Ã©`), and R2 `put` accepts bytes.

## [0.18.0] - 2026-10-20

### Added

- Porffor Alpha 18 (`@sproutboat/toolchain` 0.9, `@sproutboat/runtime` 0.18).
- Standalone sprouts stream `ReadableStream` response bodies chunk by chunk, so
  Server-Sent Events and long responses work; a client that disconnects cancels
  the stream.
- `HTMLRewriter` (Cloudflare's API, output matching lol-html),
  `CompressionStream`/`DecompressionStream` (gzip, deflate, deflate-raw),
  `structuredClone`, `Event`/`EventTarget`/`AbortController`,
  `TextEncoderStream`/`TextDecoderStream`, and more Web Crypto (SHA-1, MD5,
  HMAC-SHA1, `exportKey`, `generateKey`).
- Fetch-spec `Request`, `Response`, `Headers`, `Blob` and `FormData`: byte bodies
  go out as bytes, body readers read `ReadableStream` bodies, and `JSON.parse`
  applies its reviver.

### Fixed

- `ctx.waitUntil` work no longer delays the response.
- `setTimeout(fn, 0)` fires on Linux.
- An edited compiler patch no longer hides behind a stale Porffor cache.

### Changed

- `Response.redirect` sends the serialized URL (`https://example.com/`), and a
  204/205/304 response with a body throws, per Fetch and workerd.
- Porffor's build cache keeps the 100 most recent builds.

## [0.17.0] - 2026-10-11

### Added

- Native Web Streams globals and global timeout/interval functions. HTTP bodies
  remain buffered.
- A pinned Better Auth 1.7.1 integration probe covering email/password signup,
  signed-cookie sessions, wrong-password rejection, signin and signout with
  an explicit memory database adapter and default password hashing.

### Changed

- Upgrade to Porffor Alpha 17, fixing dynamic number conversion, Math.round
  ties, negative zero, console precision and class-field captures.
- Fix lexical local-function return types and Uint8Array base64 options,
  padding and decoding. AES/JWE stateless auth sessions remain unsupported;
  native default password hashing currently takes about six seconds.

## [0.16.0] - 2026-10-10

### Added

- Proxy and revocable Proxy are accepted in handlers with Porffor alpha-16.
  Native regression checks cover property traps, enumeration, callable and
  constructible proxies, revocation, and frozen-property invariants.

- `URLSearchParams` and `FormData` provide live keys, values and entries
  iterators. `itty-router` 5.0.24 `IttyRouter` passes GET parameters, Unicode
  POST bodies and a 404 fallback. A basic tRPC 11.19.0 server caller also works.

### Changed

- Pin Porffor alpha-16 (`43087d4`) through `@sproutboat/toolchain` 0.6.0
  and `@sproutboat/runtime` 0.15.0. Collection iterator methods and `matchAll`
  now return iterators. Typed-array `from`, `set` offset and `join` fixes are
  supplied upstream, so their local source patches are removed.
- Native output handles Unicode console strings, clamped-array ties round
  to even, and class static initializers use the class as `this`.

### Compatibility limits

- Proxy support alone does not establish compatibility for every package.
  `qs` 6.16.0 parses and serializes nested query data in a native HTTP probe.
  Standard `itty-router` 5.0.24 `Router` still hits a labelled-break compiler
  error. String iteration still splits astral characters into UTF-16 halves.

## [0.15.0] - 2026-10-05

### Changed

- Sprouts compile with Porffor alpha-15 (`@sproutboat/toolchain` 0.5.0).
  Async functions now compile to state machines, and `console.log` no longer
  adds colour codes when its output is piped. The compatibility suite is
  unchanged at 30/32, and binary size, compile time, start-up and throughput
  are level with alpha-13.

### Performance

- Rebuilding after a small change is about 3 times faster: 2.1 to 2.4 s
  instead of 6.8 to 7.7 s for the standalone example app. Builds now compile
  from one path per project, so Porffor reuses the C units that didn't change.
  Porffor's build directories that haven't been used for a week are removed;
  they used to pile up without limit.

### Fixed

- Handlers using marked, or any bundled class whose static methods create
  instances of the class itself, work again. Since 0.12.6 they failed with
  `TypeError: value is not a constructor` (baronunread/sproutboat#256).
- An ISO date's timezone offset could flip sign, so `-00:30` sometimes parsed
  as `+00:30`, depending on what sat next to the string in memory.

## [0.14.0] - 2026-10-04

### Changed

- `fetch()` reaches any public address with no configuration, and never a
  private or reserved one: loopback, private networks, link-local and cloud
  metadata, and their IPv6 forms. The check runs on the resolved address at
  connect time, in deployed sprouts and standalone binaries alike. Operators can
  allow specific addresses with `SB_EGRESS_ALLOW`
  (baronunread/sproutboat#174).
- Every build writes `bindings.json`, so every deployment gets a broker.

### Deprecated

- `outbound` in `sproutboat.jsonc` is ignored with a warning, and will be
  refused in a later release.

### Fixed

- `fetch()` to an IPv6 literal such as `http://[::1]:9/` works in standalone
  binaries; `URL.hostname` used to come back as `[`.

## [0.13.0] - 2026-10-04

### Added

- `sproutboat build` reads `_headers` and `_redirects` (Cloudflare Pages
  format) from the assets directory and writes the rules into `assets.json`.
  The deployed edge applies them: redirects before any file lookup, header
  rules on edge-served files (baronunread/sproutboat#61).

## [0.12.7] - 2026-10-03

### Fixed

- Writing past the end of a typed array is ignored instead of overwriting
  neighbouring memory. `a[-1] = x` no longer writes `a[0]`
  (`@sproutboat/toolchain` 0.4.23, baronunread/sproutboat#241).
- `join()` and `toString()` work on typed arrays. `Uint8Array.join` returned
  garbage, and a `Uint16Array.join` could kill the process
  (`@sproutboat/toolchain` 0.4.24, baronunread/sproutboat#242).
- KV stores binary values: `put()` of an `ArrayBuffer` or typed array keeps
  its bytes instead of storing `"0,1,2,..."`. `get(key, type)` supports
  `"text"`, `"json"` and `"arrayBuffer"` (baronunread/sproutboat#233).
- `fetch()` and service-binding request bodies send an `ArrayBuffer` or typed
  array as its exact bytes, in standalone builds and through the broker. The
  standalone client also no longer cuts a body off at its first zero byte
  (`@sproutboat/runtime` 0.13.5, `@sproutboat/wire` 0.9.3,
  baronunread/sproutboat#232).

## [0.12.6] - 2026-10-03

### Fixed

- `String.prototype.replaceAll` is linear: replacing in a 2.1 MB string took
  about 42 s and now takes 71 ms (`@sproutboat/toolchain` 0.4.20,
  baronunread/sproutboat#237).
- uuid and @noble/hashes work. Four compiler bugs and one runtime bug were
  behind them (baronunread/sproutboat#238):
  - Integer typed-array stores wrapped wrongly: `uint32[i] = x | 0` stored 0
    for negative `x`, and `fill`/`set`/`from` were affected too.
  - `typedArray.set(source)` with no offset copied nothing and wrote into the
    wrong memory.
  - `~x` was wrong for values above 2^31.
  - Typed-array reads past the end returned neighbouring memory instead of
    `undefined`.
  - A handler's own top-level `URL` (uuid exports one) replaced the runtime's
    `URL` class and crashed the binary at startup. The handler now runs in its
    own scope.

  SHA-256, HMAC and uuid v5 now match Node (`@sproutboat/toolchain` 0.4.22,
  `@sproutboat/runtime` 0.13.4).

## [0.12.5] - 2026-10-02

### Fixed

- Floating-point results on arm64 now match JavaScript. The C compiler fused
  `a * b + c` into one instruction that rounds once, where JavaScript rounds
  twice, so code like a seeded random-number generator drifted from V8.
  Builds now use `-ffp-contract=off` (`@sproutboat/toolchain` 0.4.18,
  baronunread/sproutboat#235).
- Standalone binaries answer HTTP/1.0 requests instead of returning
  `505 HTTP Version Not Supported`, so they work behind nginx's default
  `proxy_http_version 1.0`. The connection closes after the response, as
  HTTP/1.0 expects (`@sproutboat/toolchain` 0.4.19,
  baronunread/sproutboat#236).
- Binary responses from outbound `fetch()` and service bindings arrive intact.
  `arrayBuffer()` and `bytes()` returned a corrupted body (a 31,340-byte font
  came back as about 30,000 bytes), in standalone builds and through the
  broker alike. `text()` and `json()` are unchanged (`@sproutboat/runtime`
  0.13.3, `@sproutboat/wire` 0.9.2, baronunread/sproutboat#232).

### Changed

- The standalone kitchen-sink checks a raw HTTP/1.0 request.

## [0.12.4] - 2026-10-01

### Fixed

- Non-ASCII text read back from bindings no longer comes back garbled:
  `"café"` was returned as `"cafÃ©"` from D1 rows, KV values, cached
  responses, R2 metadata and SQLite error messages, in standalone builds,
  `sproutboat dev` and platform deployments alike. The data itself was stored
  correctly. Fixed in `@sproutboat/runtime` 0.13.1
  (baronunread/sproutboat#189).
- Async handlers no longer start failing on every request after a few
  requests. An async function returning `null` (an anonymous session lookup,
  say) had its promise rejected with `TypeError: Cannot get property of null`
  once a `new Date().toISOString()` call had run, and the handler never
  recovered. The cause is a Porffor promise-resolution bug, patched in
  `@sproutboat/toolchain` 0.4.17 (baronunread/sproutboat#168).
- Uncaught exceptions from `fetch`, `scheduled()` and `alarm()` are now logged
  to stderr as `Uncaught (in fetch) Error: ...` before the 500. They used to be
  swallowed silently (`@sproutboat/runtime` 0.13.2).

### Changed

- The kitchen-sink example reads its JSON body with `request.json()`, which
  decodes UTF-8, instead of parsing `request.body`, which holds the raw bytes.
  Its conformance suite now checks that non-ASCII text round-trips through D1.

## [0.12.3] - 2026-10-01

### Changed

- Builds use Porffor alpha-13 (`547c781`), up from alpha-10, through
  `@sproutboat/toolchain` 0.4.16. Alpha-11 to alpha-13 add array and typed
  array fast paths, closure and module codegen fixes, a basic `RegExp`
  search, a `String.prototype.normalize` stub and lowercase JSON hex escapes.
  Compatibility is unchanged at 30/32 handlers and binaries are about 1.7%
  smaller.

## [0.12.2] - 2026-10-01

### Fixed

- `sproutboat dev` no longer kills a large app's sprout with SIGBUS (exit 138)
  on its first request. Every async function runs on its own fiber stack,
  which Porffor fixes at 256 KiB, and the unoptimised code `dev` builds
  overflowed it within a few nested awaits. `@sproutboat/toolchain` 0.4.15
  raises it to 8 MiB; only touched pages cost memory. Release builds had the
  same limit at a higher threshold, so a deep async chain could crash a
  deployed sprout the same way (baronunread/sproutboat#178).

## [0.12.1] - 2026-09-30

### Fixed

- `sproutboat` with no arguments linked the platform repository and said to
  use `bunx`, not `npx`. The CLI has shipped as a self-contained binary since
  0.11.0, so `npx` works; the help now links https://docs.sproutboat.com.
- Handler types now declare `batch.ackAll()`/`retryAll()`, per-message
  `delaySeconds` in `sendBatch()` and D1 `raw()`, matching the runtime.
  Comments that said direct R2 uploads are unavailable standalone, and that an
  un-acked queue message is redelivered, are corrected.

### Changed

- `examples/runtime-comparison` runs one Worker-style app on Node, workerd and
  a standalone Sproutboat binary and checks every response;
  `benchmarks/v0.12.0` holds the first tagged run, which sproutboat.com
  renders.

## [0.12.0] - 2026-09-28

### Added
- Run three original Cloudflare Worker examples unchanged: JSON responses,
  cookie parsing, and redirects. The example suite now checks 21 native apps.
- Pass `(request, env, ctx)` to fetch handlers using the 2026-09-28
  compatibility date while preserving the earlier two-argument form for older apps.

### Changed
- Update to Porffor alpha 10 via `@sproutboat/toolchain@^0.4.14` and use
  `@sproutboat/runtime@^0.13.0` for native request decoding and redirects.

## [0.11.13] - 2026-09-26

### Added
- Record compile duration in the artifact manifest so the platform can show it per deployment.
- Support selected `node:path`, `node:url`, and `node:querystring` APIs in handlers.

### Changed
- Reuse checksum-verified native binaries for identical release builds and
  refresh broker asset sidecars without recompiling the handler.
- Report native compilation time and binary cache status after `build`.
- Reject unsupported service bindings before starting a standalone build.
- Fetch the pinned Mozilla CA bundle from curl's dated archive so new upstream
  revisions do not break fresh standalone builds.
- Update the pinned toolchain to `0.4.13` and the artifact contract to `0.3.0`.

## [0.11.12] - 2026-09-24

### Changed
- Porffor alpha 9 handles ESM modules without the external esbuild executable.
  The CLI now requires `@sproutboat/toolchain@^0.4.12`, runtime `^0.12.1`,
  and wire `^0.9.1`.
  Removed the CLI's esbuild dependency, platform binary copies, and compile-time
  PATH lookup. Handler validation and shimming still use Bun's built-in bundler.
  The required `esbuildVersion` manifest field remains for older artifact
  readers and now records `unused`.
- Local `dev` rebuilds keep a stable generated entry path for each process, so
  Porffor alpha 9 can reuse unchanged compiled C units. In a local `hello`
  handler-edit comparison, compilation took 549 ms with the stable path versus
  1,505 ms with changing paths. Candidate binaries remain isolated.

## [0.11.11] - 2026-09-24
### Fixed
- Updated the native runtime to `0.12.0` so repeated HMAC signing uses the raw
  digest bytes between rounds, matching WebCrypto and existing password hashes.
- Updated the toolchain to `0.4.11` so `Uint8Array.from({ length: 16 }, mapFn)`
  produces the intended key bytes in standalone native builds.
- Added the two-round HMAC vector to broker and standalone conformance checks.
## [0.11.10] - 2026-09-18
### Changed
- Bumped `@sproutboat/toolchain` to `0.4.10`, pinning Porffor to the
  `alpha-7` tag. All local patches (render.js, uwebsockets.js) verified
  against the real alpha-7 source — no anchor drift, kitchen-sink
  conformance and the full test suite pass.

## [0.11.9] - 2026-09-17
### Fixed
- Bumped `@sproutboat/toolchain` to `^0.4.9` and `@sproutboat/runtime` to
  `^0.9.6`. `0.11.6`'s toolchain pin (`^0.4.5` since `0.4.2`) predated a
  native R2 size-gating feature that shipped in `0.4.6`/`0.4.7` with a
  misplaced `#endif` in the generated C++ guard, breaking every R2-free
  native build with a compiler error. The fix landed as `0.4.8`, but that
  version got stuck permanently conflicted on npm after an interrupted
  trusted-publish attempt, so `0.4.9`/`0.9.6` revert the feature outright
  instead: R2 transfer support is native code again, always compiled in
  with 404 stubs where unused, same as before it existed. It saved ~11KB
  of `__text` (~1.3% of a typical binary) and didn't even change the
  shipped file size on macOS, since `__TEXT` is page-aligned there — not
  worth the guard-placement bug class it introduced.

## [0.11.8] - 2026-09-17
### Fixed
- Bumped `@sproutboat/runtime` to `^0.9.4`, fixing broker-backed
  native-fetch builds after the direct R2 download ABI gained an `ETag`
  accessor.

## [0.11.7] - 2026-09-16
### Added
- Direct R2 transfers now route through the local dev broker, so `sproutboat
  dev` exercises the same upload/download path a deployed sprout uses
  instead of a separate dev-only stand-in. Documented with a new R2
  multipart upload guide.

### Fixed
- Direct transfer connections no longer produce spurious log noise.
- Bumped `@sproutboat/toolchain` to `^0.4.2`, updating the pinned Porffor
  compiler to alpha 6 and removing a promise-resolution workaround alpha 6
  superseded.

### Changed
- CI now cross-builds the macOS x64 CLI on a macOS 14 runner.

## [0.11.6] - 2026-09-15
### Fixed
- The 100% CPU livelock on a `fetch` handler that resolves a promise with a
  plain object (baronunread/sproutboat#168). Root cause was
  `__Porffor_promise_resolve`'s `.then` duck-type probe spinning forever on a
  prototype-chain fixed point instead of terminating; patched in
  `@sproutboat/toolchain` alongside the other local Porffor patches. Bumped
  `@sproutboat/toolchain` to `^0.4.1` to pick it up.
- `new Response(r2Object.body)` corrupted any binary R2 object (each byte
  0x80-0xFF doubled on the wire): the runtime couldn't tell opaque bytes
  apart from a Latin-1-range string, so it UTF-8-encoded them a second time
  (baronunread/sproutboat#177). Added `R2Object.toResponse(init?)`, which
  serves the bytes unmodified. Bumped `@sproutboat/runtime` to `^0.7.1` and
  `@sproutboat/wire` to `^0.6.0` to pick this up, along with the R2
  file-backed storage rework (baronunread/sproutboat#56) both depend on.
- `sproutboat-env.d.ts`'s generated secret comment named the wrong command
  (`secrets set`; the real one is `secrets put`), `SproutboatHandler` claimed
  there is no `ctx`/`ctx.waitUntil` (shipped since #57/#171), and
  `docs/standalone.md` still said a missing secret refuses the boot (0.11.1
  changed that to throwing on first use instead).

## [0.11.5] - 2026-09-14
### Fixed
- Bumped `@sproutboat/runtime` to `^0.6.6`. `__sbEntry` called `handlers.fetch()`
  (and the `scheduled`/`queue`/`alarm` trigger paths) with no try/catch at all:
  any synchronous throw, or a rejected async handler promise, propagated all
  the way up and crashed the whole process: not just the request that hit
  it, but every other in-flight and future request on that sprout, until
  whatever supervises it restarted the binary (baronunread/sproutboat#179). A
  throwing/rejecting `fetch()` now returns a 500 instead. `scheduled()`/
  `alarm()` still reply `204` either way (no failure signal existed before
  this either); a throwing `queue()` falls through to the existing
  default-ack pass, same as a handler that never calls `ack()`/`retry()` on
  every message.
- Upgrading the CLI is the only way to pick this up. The runtime prelude is
  embedded in the CLI binary when that binary is built, so a project's own
  `@sproutboat/runtime` dependency has no effect on `--standalone` or
  `--target host` builds.

## [0.11.4] - 2026-09-14
### Fixed
- Bumped `@sproutboat/runtime` to `^0.6.5`, undoing a severe performance
  regression that `v0.11.3` shipped (baronunread/sproutboat#181). `0.6.4`'s
  encode fix was correct for the large inputs it targeted and badly wrong for
  small ones: an app hashing ~150-byte values through `crypto.subtle.digest`
  on every request lost **64% of its throughput** (4,700 to 1,680 req/s),
  tripled its p50 (4.6ms to 13.4ms) and grew 41% in RSS. The encoder now only
  reaches for an array once 512 bytes have accumulated, so a small input runs
  exactly like `v0.11.2` while a large one keeps the `#180` fix.
- Upgrading the CLI is the only way to pick this up. The runtime prelude is
  embedded in the CLI binary when that binary is built, so a project's own
  `@sproutboat/runtime` dependency has no effect on `--standalone` or
  `--target host` builds. Anyone on `v0.11.3` should move to this release;
  `v0.11.2` is the last unaffected version before it.

### Changed
- The `darwin-x64` platform package is now cross-compiled on the arm64 macOS
  runner instead of built natively on `macos-13`. GitHub's only x64 macOS pool
  routinely left that leg queued for 30+ minutes and blocked two releases,
  including `v0.11.3`, where the root package published while its own
  `optionalDependency` on `@sproutboat/cli-darwin-x64` was still waiting on it.
  Nothing in the package needs x64 hardware to produce. `scripts/build-cli.ts`
  gains `--target <os>-<arch>` for this.

## [0.11.3] - 2026-09-14
### Fixed
- Bumped `@sproutboat/runtime` to `^0.6.4`, picking up the encode-side half of
  the same `O(n^2)` string-building bug `v0.11.2` fixed on the decode side.
  `__sbToBytes` sits behind every `crypto.subtle` call a handler makes:
  `digest`, `importKey`, `sign`, `verify` and the PBKDF2/scrypt path all funnel
  their data, keys, salts and signatures through it, so hashing a request body
  was quadratic in the body's size. `__sbHexOrBytes`, which decodes the
  `expected` side of an HMAC verify, was worse still; it rewrote its
  accumulator's last character on every odd nibble, copying the whole string
  twice per byte (baronunread/sproutboat#180).

## [0.11.2] - 2026-09-14
### Fixed
- Bumped `@sproutboat/runtime` to `^0.6.3`. `v0.11.1` bumped it to `^0.6.2`,
  which fixed the mojibake but not a second, compounding bug in the same
  code path: `__sbFromUtf8` built its result with repeated `out +=` string
  concatenation, which is `O(n^2)` in Porffor's runtime (no rope/cons
  string optimization). A fresh install of `v0.11.1` silently carried this
  forward, since `^0.6.2` is satisfied by `0.6.2` -- a real deployment
  regressed back to 2.6s+ per request from a plain `bun install` picking up
  that exact version, until the dependency was explicitly bumped further.

## [0.11.1] - 2026-09-13
### Fixed
- Bumped `@sproutboat/runtime` to `^0.6.2`, picking up a fix for a handler
  calling `.text()`/`.json()` on a `Response` built from raw wire bytes (the
  assets binding, outbound `fetch()`, or a service-binding `fetch()`) getting
  the bytes back undecoded instead of as real UTF-8 text
  (baronunread/sproutboat#181).

### Changed
- Added the 4 missing binding examples (`analytics`, `outbound-fetch`,
  `ratelimit`, `vars-secrets`) referenced live by the site's bindings page,
  and wired them into `examples/smoke.ts`.
- Corrected `vars-secrets`' doc comment: a standalone binary does not refuse
  to start when a declared secret is missing; it starts fine and only throws
  on first use of the missing secret.

## [0.11.0] - 2026-09-13
### Added
- `sproutboat toolchain doctor [--json]`: reports the whole toolchain's state
  at a glance — Zig, Porffor, SQLite, BearSSL, and uWebSockets
  versions/paths/presence, plus C compiler/archiver/SDK prerequisites.
- Self-contained platform packages (baronunread/sproutboat#134, #166):
  `@sproutboat/cli-<os>-<arch>` now ships a vendored, sha256-verified Zig
  archive and the patched Porffor source alongside the native binary. A fresh
  install's first build needs no network for either.
- `optionalDependencies` restored on the root package: `npm install
  sproutboat` resolves the real native binary for your platform again.
- `scripts/build-cli.ts --all`: cross-compiles all four platform binaries
  from one machine, for a maintainer building a full release without
  waiting on CI.

### Fixed
- Host builds (`build --target host`, `dev`, `build --standalone`) no longer
  require a system C compiler. They prefer one when present; when none is
  found, they fall back to the vendored Zig cross-compiler targeting the
  host itself — covering uWebSockets/SQLite/BearSSL's own object compiles
  and Porffor's final link alike.
- Zig is validated right after download (confirmed to actually link the
  linux-x86_64-musl target) instead of failing unexplained mid-build.
- Native dependency caches (Zig, SQLite, BearSSL, uWebSockets) are locked
  during publication and rebuild, and keyed by compiler identity — a
  concurrent build or a stale/corrupted cache entry can no longer be
  silently reused.
- Non-ASCII Latin-1-range strings emitted as raw bytes under
  `charset=utf-8` (baronunread/sproutboat#172), fixed upstream and pulled in
  via the `@sproutboat/runtime`/`@sproutboat/toolchain` bump.
- Binary static assets and proxied bodies corrupted by the #172 fix itself
  (baronunread/sproutboat#176), fixed upstream and pulled in via the same
  bump.
- A capability check rejected any code declaring a local `process()` member,
  blocking `zod` (baronunread/sproutboat#132), fixed upstream and pulled in
  via the same bump.

### Removed
- The Bun-fallback launcher: `bin/sproutboat.cjs` no longer runs
  `src/main.ts` under `bun` when no platform binary is installed — the
  platform binaries are guaranteed present now that they're published and
  self-contained.

### Docs
- `docs/standalone.md`: documents the `toISOString()`-after-async-resume
  livelock (baronunread/sproutboat#168) and its `Date.now()` workaround;
  corrects an earlier note that wrongly called it `Date`-specific.
- Release provenance notices published alongside toolchain diagnostics.

## [0.10.3] - 2026-09-11
### Added
- Rate-limiter result carries `resetAt`: `env.<NAME>.limit({ key })` now returns
  `{ success, resetAt }`, where `resetAt` is epoch ms for when the fixed window
  rolls, so a `429` can send an accurate `Retry-After`
  (baronunread/sproutboat#69). Additive; callers reading only `success` are
  unaffected.

### Changed
- `@sproutboat/runtime` and `@sproutboat/wire` bumped to `^0.5.0`; they carry
  the `resetAt` value the rate-limiter type now declares.

### Docs
- `docs/standalone.md`: dropped the stale "outbound `fetch()` speaks `http://`
  only" bullet. Standalone binaries link BearSSL and verify HTTPS against the
  Mozilla root set (see "TLS, in both directions"). Added a
  dev/standalone/deployed parity note: every binding op, rate limiters and
  `request.cf.clientIp` with `SB_TRUSTED_PROXIES` included, behaves the same
  under `sproutboat dev` as in a standalone binary and a deployed sprout.
- `capability-http-sync-v0.md`: documented async handlers. `fetch` may return a
  promise it creates (not a `.then()`-chained one, which hangs); async responses
  omit `x-sb-cpu-ms`; `crypto.subtle` digest/sign/verify are async in signature
  only over synchronous inline C, so per-request hashing costs no I/O.

## [0.10.2] - 2026-09-11
### Fixed
- The one-time Zig download no longer depends on ziglang.org being reachable.
  It now pulls from a random Zig community mirror, with ziglang.org kept only
  as a last resort, and tries the mirrors in turn on failure. ziglang.org
  rate-limits the multi-megabyte tarballs and had been timing out mid-build,
  with no fallback (baronunread/sproutboat#166). The archive sha256 is still
  enforced whatever the source. `SPROUTBOAT_ZIG_URL` overrides the source;
  `SPROUTBOAT_ZIG` still points at a prebuilt binary.
- A leftover `~/.cache/sproutboat/zig-<version>/` directory from an earlier
  cache layout is removed on the next build instead of sitting unused.

## [0.10.1] - 2026-09-11
### Fixed
- `npm install sproutboat` / `bunx sproutboat` work again. 0.10.0's launcher
  hard-required per-platform `@sproutboat/cli-*` packages that are not published
  yet, so it always failed with "optional package … is missing". The launcher
  now falls back to running `src/main.ts` with Bun when no platform binary is
  installed (the v0.9.0 model), and `optionalDependencies` are dropped until the
  binaries actually ship. 0.10.0 is deprecated on npm.
- `sproutboat --version` and the deploy banner report the real version instead
  of a hard-coded `0.9.0` when run from the npm package rather than a
  `bun build --compile` binary.
- `sproutboat build` / `deploy` locate `esbuild` via the installed dependency,
  not just `process.execPath`'s directory, so bundling works on the Bun
  fallback path.
- The launcher no longer hangs when it receives `SIGINT` / `SIGTERM` while
  forwarding a signal to a running platform binary.

## [0.10.0] - 2026-09-11
### Added
- Per-platform native CLI: `npm install sproutboat` pulls a prebuilt binary for
  the host (`@sproutboat/cli-{darwin,linux}-{arm64,x64}`) behind a thin launcher
  that preserves signals and embeds its own version, so the CLI runs without Bun
  on `PATH`.
- Porffor is fetched on the first build, not installed as a dependency: the
  pinned commit is downloaded into `~/.cache/sproutboat`, SHA-256 verified, and
  patched there. Installation clones nothing and runs no Git, Make or compiler.
- `request.cf.clientIp` in standalone builds, from a server-set
  `x-sb-remote-addr`, with `SB_TRUSTED_PROXIES` for `X-Forwarded-For` resolution
  behind a reverse proxy (baronunread/sproutboat#163).
- `env.<D1>.backup(name?)` — an online, integrity-checked single-file snapshot
  of a D1 database via `VACUUM INTO`, on both the embedded and broker transports
  (baronunread/sproutboat#164).
- Rate Limiting binding: `ratelimiters: [{ binding, limit, period }]` in
  `sproutboat.jsonc` gives `env.<NAME>.limit({ key }) -> { success }`, a
  fixed-window counter on both transports (baronunread/sproutboat#69).
- `crypto.subtle` subset: `digest` (SHA-256/384/512) and HMAC
  `importKey` / `sign` / `verify`, backed by reference SHA-2 as inline C so it
  works on both transports (baronunread/sproutboat#133). No ECDSA or AES yet.
- `crypto.scryptVerify(password, salt, expected, { N, r, p })` — a verify-only
  scrypt (RFC 7914) for migrating password hashes made by Node/Bun `scrypt`
  (baronunread/sproutboat#153). Not a blessed KDF for new credentials.
- `x-sb-cpu-ms`: per-invocation CPU time, carried on the handler response.

### Fixed
- `303` (and every other status not in Porffor's table) no longer resets the
  connection on standalone builds (baronunread/sproutboat#156).
- Handler `console.log` / `console.error` reach stderr, unbuffered, in
  standalone builds instead of vanishing (baronunread/sproutboat#165).
- `sproutboat dev` no longer leaves the previous sprout running across a
  rebuild, delivers no triggers to a candidate that failed to start, and cleans
  up every failed setup path on rebuild and on shutdown.
- The Zig toolchain cache is hardened against a partial or concurrent download.

### Changed
- Porffor pin bumped alpha-4 → **alpha-5** (`1f4ae4ae`); the same `UWS_COMMIT`,
  so no uWebSockets re-vendor.
- Config parsing, the artifact manifest, the binding broker, the wire assets and
  the whole native-fetch runtime (prelude + transports) now come from published
  `@sproutboat/*` packages; the CLI keeps thin re-export shims. The Porffor pin
  and its source patches moved to `@sproutboat/toolchain`.
- Broker cron / queue / alarm delivery is gated by a local signal, so only a
  promoted candidate runs timers.

### Performance
- Embedded transport caches prepared statements per database (FIFO, 32/db)
  instead of recompiling the SQL on every binding op — the op boundary drops
  from ~0.6 ms to tens of µs (baronunread/sproutboat#155).
- The broker's due-queue and due-alarm polls are indexed.

### Docs
- `docs/standalone.md` documents the single-threaded execution model and the
  `SO_REUSEPORT` multi-process recipe for scaling past one core
  (baronunread/sproutboat#154); the embedded transport also sets
  `PRAGMA busy_timeout` so shared-data-dir writers wait instead of failing.
  Also: the client-IP behaviour and backing up D1.

## [0.9.0] - 2026-09-07
### Added
- KV content management: `kv key get`, `put`, `delete`, and `list`; bounded
  `kv bulk get`, `put`, and `delete`; and cursor-paginated `kv export` files
  that can be restored with `kv bulk put`.
- CLI integration coverage for pagination, bounded batches, text and file
  output, overwrite refusal, and cleanup after failed exports.
- `sproutboat-env.d.ts` generation from project bindings.
- Focused runnable examples for every supported binding.

### Fixed
- Static assets keep arbitrary binary bytes when they travel through the broker.
- KV exports use a permission-restricted temporary file and move into place only
  after a complete export. Failed exports leave neither partial output nor a
  temporary file behind.
- First-host builds no longer require Git or Make.

### Changed
- Development binaries compile with Porffor `-O0` for faster iteration.
- The installation docs state that the CLI requires Bun and should be invoked
  with `bunx` rather than `npx`.

## [0.8.0] — 2026-09-07
### Added
- `sproutboat build --standalone`: one executable that carries its own bindings.
  SQLite is compiled into the sprout, so a ~2 MB file serves KV, D1, R2, queues,
  Durable Objects, alarms, analytics and assets with nothing beside it on disk —
  no Bun, no broker, no control plane. State lives in `<name>.data/store.sqlite`
  plus `d1/<binding>.sqlite`, the same layout `sproutboat dev` writes, which is
  what lets one conformance suite hold both backends to the same behaviour.
  Secrets come from the environment (then `<data>/secrets.json`) and a missing
  one refuses the boot, listing every name at once, rather than throwing on the
  first request that needs it. Cron ticks, queue batches and DO alarms run on
  in-process timers; assets are baked in, capped at 8 MB.
- Outbound TLS from a standalone binary. `fetch("https://…")` verifies against
  curl's Mozilla-derived root set via BearSSL, linked in beside SQLite
  (1.86 → 2.02 MB). `SB_CA_BUNDLE` adds a private or corporate CA to that set;
  it only ever adds trust, and nothing disables verification.
- Durable Object alarms: `setAlarm` / `getAlarm` / `deleteAlarm` and the
  `alarm()` handler. At most one alarm is pending per object and a later
  `setAlarm` replaces it, matching Workers. Delivery claims before running, so
  an `alarm()` that schedules its own next run is not erased by the delivery
  that invoked it.
- Service bindings: `env.<BINDING>.fetch()` reaches another deployment on the
  same node through the edge on loopback. This is the CLI half; a binding that
  resolves to nothing reports the target as undeployed rather than failing as a
  502.
- Binary values in the binding frame. An R2 object body now travels beside the
  JSON rather than encoded inside it.
- `SB_FETCH_MAX_BYTES` (32 MiB default) caps an outbound response body. An
  unbounded upstream could previously drive a sprout's memory to whatever it
  chose to send.

### Fixed
- `d1.exec` ran only the first statement of a multi-statement script, so a
  schema built in one `exec()` call silently created only its first table.
- `r2.get` / `head` / `put` / `list` returned flat fields where the shim reads
  `r.object`, and `ae.query` omitted the `count` its caller reads.
- Trigger authentication accepted *any* caller when no token was configured.
  The hole predates this release; a standalone binary listening on a public
  interface is what made it reachable.
- Binary R2 values were corrupted in transit — `0x08` and `0x0c` arrived as
  `b` and `f`.
- A retried binding call could apply a write twice. Every request now carries an
  id and the broker replays the cached reply for a repeat of a mutating op
  instead of performing it again.

### Changed
- A dropped broker connection is retried four times with 0/5/25/100 ms backoff
  instead of failing after one attempt, which covers a broker restart mid-call.
- The bundled (Bun) standalone backend is gone. The embedded one passes the same
  suite at 1.9 MB against 63 MB, and TLS removed its last real advantage.
- A native-fetch binary cannot see `argv` — Porffor's runtime init calls
  `porf_init(0, NULL)` — so a standalone binary is configured through `PORT`,
  `SB_DATA_DIR` / `SPROUTBOAT_DATA` and the environment only, never flags.

### Performance
- An 8 MB R2 put through the broker went from 255 MB to 149 MB peak RSS.
- The broker's frame reader no longer re-concatenates its buffer per chunk.

## [0.7.0] — 2026-09-06
### Added
- `compatibility_date` now reaches the artifact instead of being validated and
  dropped. It is recorded in `manifest.json` as `compatibilityDate` and baked
  into the binary as `__sbCompat`, so a future runtime change can be gated on
  `__sbCompat >= "YYYY-MM-DD"` and old binaries keep the semantics they were
  compiled with. The manifest field is optional and `schemaVersion` stays at 2,
  so artifacts built before this release remain deployable and rollback keeps
  working.
- A version-skew warning. Control planes advertise `x-sproutboat-control` and
  `x-sproutboat-min-cli` on every `/api/` response; when this CLI is below the
  advertised minimum it says so once per run, instead of leaving the user with
  an unexplained 400. A control plane that predates the handshake sends no
  headers and nothing changes.
- `CONTRACTS.md`, generated from source in the same style as `SURFACE.md`: the
  broker ops, storage tables, manifest fields and config keys that a release may
  not break, plus golden fixtures for the manifest and the storage format so a
  regression fails a test rather than a user's deployment.

## [0.6.1] — 2026-09-06
### Fixed
- `sproutboat queues` help (and the generated `SURFACE.md`) claimed queue
  consumers "are not implemented yet". They are implemented, and they run on
  the deployed path as well as under `dev`: the supervisor passes
  `--sprout-url` to the broker, which delivers messages in batches, retries a
  failed or explicitly-retried message after 5s, and stops delivering it after
  5 attempts. The summary now describes what actually happens.

### Changed
- Tooling only, no change to how the CLI behaves: oxfmt is scoped to the JS
  family with the pre-commit hook's glob matched to it, TypeScript moves
  5.9 → 7.0, and the GitHub Actions group is bumped.

## [0.6.0] — 2026-09-05
### Added
- `bindings.json` now carries `vars` — the baked plain values a sprout was
  built with — so the control plane can show what a version was compiled
  against. They ride along for display only; the broker never serves them,
  they are compiled into the sprout itself. A project whose only binding
  config is `vars` now gets a sidecar written at all, where before it got
  none.

### Changed
- Tooling only, no change to how the CLI behaves: the tree is now formatted
  with oxfmt 0.66.0 (the config landed in 0.5.0 but was never run over the
  tree), markdown is excluded from formatting, a lefthook pre-commit hook
  formats staged files and lints, the last 10 oxlint warnings are cleared,
  and CI gates lint alongside typecheck and test.
- README rewritten shorter: a logo lockup that survives both GitHub themes
  (`docs/logo-light.svg` / `docs/logo-dark.svg` behind a `<picture>`), the
  everyday commands as a five-row table, and the full command inventory left
  to the generated `SURFACE.md` instead of duplicated by hand.

## [0.5.0] — 2026-09-03
### Added
- `dev [--port <n>] [--no-watch]` — run the project on this machine against a
  real broker (KV/D1/secrets/etc. all work), rebuilding on save.
- `build --target host` — compile for the machine doing the build instead of
  cross-compiling for a box; what `dev` uses, and runnable standalone.
- Handlers may now `import` — relative modules across the project, and npm
  packages from the project's own `node_modules`. The entry point is bundled
  before it reaches Porffor; the capability checks run against that bundled
  output, so a dependency can't reach `process`/`Bun`/`node:*` any more than
  hand-written code can.
- `sproutboat init` scaffolds a `.gitignore` (`.sproutboat/`, `.dev.vars`,
  `node_modules/`) alongside the project files, unless one already exists.

### Fixed
- Async `fetch` handlers hung indefinitely — `__sbEntry` chained the #28
  CPU-time tag onto the handler's own promise, and Porffor's native-fetch
  server only resolves a promise a handler returns directly, never one
  derived from `.then()`.
- `new Proxy(...)` compiles under Porffor alpha-4 and then silently ignores
  every trap — a trapped property just reads back `undefined`. `check` now
  rejects it before that reaches a deploy as an unexplained 502.
- `sproutboat init` crashed with a raw `EEXIST` stack trace, and could leave
  a half-scaffolded project, if `src/index.js` already existed but
  `sproutboat.jsonc` didn't. Both targets are checked before either is
  written.
- Re-running `sproutboat build` (or `dev`'s rebuild-on-save) could fail to
  link: the artifact directory is content-addressed, so an unchanged rebuild
  targeted the previous binary, which was `chmod 0555` and possibly still
  running.
- The broker's local dev state directory was never created before opening
  its SQLite file, so a first `sproutboat dev` run failed outright.

### Changed
- Lint: adopted the anti-slop Oxlint plugin and migrated the tree onto it —
  no more bare `unknown`/`Record<string, unknown>` at binding boundaries,
  every non-const type assertion carries a `SAFETY:` comment.

## [0.4.11] — 2026-09-02
### Changed
- README rewritten for current commands and config; points at the docs site.

## [0.4.10] — 2026-09-02
### Changed
- `domains`: prints the A record to add, and any DNS reachability warning.

## [0.4.9] — 2026-09-02
### Changed
- `deploy` (#80): dropped the client-side dedup check in favour of trusting
  the server's own no-op response.

## [0.4.8] — 2026-09-02
### Fixed
- `deploy` (#80): no longer skipped the upload when only assets or bindings
  had changed but the sprout binary hadn't.

## [0.4.7] — 2026-09-02
### Added
- `deploy` auto-provisions an id-less storage binding (wrangler-style):
  creates the account-level resource, writes its id back into
  `sproutboat.jsonc`.

## [0.4.6] — 2026-09-02
### Added
- `sproutboat resource` — manage account-level storage resources directly.
- `sproutboat.jsonc` storage bindings accept `{ binding, id }`, not just a
  bare name.
### Changed
- Broker keys KV/R2/queue/D1 stores by resource id when one is bound, so the
  data survives a redeploy and can be shared across projects.

## [0.4.5] — 2026-09-02
### Changed
- `deploy` dropped the "✓ serving" line — silence now means the health check
  passed.

## [0.4.4] — 2026-09-02
### Added
- `--version`, a once-a-day update-available notice, a richer deploy echo.
### Changed
- Misuse now exits `2` (getopt convention) instead of `1`.

## [0.4.3] — 2026-09-02
### Changed
- `--help` output: grouped, emoji-labelled, aligned — was one wall-of-text
  usage line.

## [0.4.2] — 2026-09-02
### Added
- `tail --sprout` streams the running sprout's and broker's stdout/stderr.
### Changed
- `deploy` waits for the health check and prints every binding in the
  report; `delete` takes flexible args plus `?confirm`; the banner reads the
  real installed version.

## [0.4.0] — 2026-09-01
### Added
- `sproutboat domains` and `sproutboat secrets` commands.
- `deploy` uploads the `bindings.json` / `assets.json` sidecars alongside
  the sprout binary.
- The worker self-reports per-invocation CPU time (`x-sb-cpu-ms`).
- Deploy surfaces a Porffor pin drift warning when the live version was
  built against a different compiler pin than the one about to deploy.
### Changed
- Renamed "worker" to "sprout" throughout the CLI, broker, and examples.

## [0.3.0] — 2026-09-01
### Added
- Published to npm via Trusted Publishing (OIDC) — no token secret in CI.
### Changed
- `src/wrap.ts` extracted with `runtime/*` subpath exports, so the monorepo
  can consume the binding/manifest contracts as a dependency instead of a
  hand-vendored copy.
- CSPRNG-backed `crypto.getRandomValues`; the deploy binary is stripped.
- One long-lived broker connection per worker instead of reconnecting on
  every binding call; `env.<SECRET>` memoized; `assets.get` made synchronous
  with the broker service; WAL + `synchronous=NORMAL` and parameterised
  `LIMIT` back-ported from the monorepo's broker.

## [0.2.1] — 2026-08-31
### Changed
- Ships a prebuilt uWebSockets archive, so the first build needs neither
  `git` nor `make` on `PATH`.

## [0.2.0] — 2026-08-31
Initial release, extracted from the `sproutboat` monorepo (`apps/cli`) as
its own package.
### Added
- Cross-compiles a handler to a static `linux-x86_64` binary with Porffor +
  Zig — no Docker.
- Static assets binding, with the `examples/kitchen-sink` Astro app as a
  worked example.
- `SURFACE.md`, generated and drift-checked against the actual command/env
  surface.
### Changed
- Patches Porffor at build time rather than via a `postinstall` hook.
- Renamed the package to `sproutboat` (was `@sproutboat/cli`); dropped the
  `sprout` bin alias in favour of a user-defined shell alias.

[Unreleased]: https://github.com/sproutboat/cli/compare/v0.81.1...HEAD
[0.81.1]: https://github.com/sproutboat/cli/compare/v0.81.0...v0.81.1
[0.81.0]: https://github.com/sproutboat/cli/compare/v0.80.1...v0.81.0
[0.80.1]: https://github.com/sproutboat/cli/compare/v0.80.0...v0.80.1
[0.80.0]: https://github.com/sproutboat/cli/compare/v0.79.0...v0.80.0
[0.79.0]: https://github.com/sproutboat/cli/compare/v0.78.1...v0.79.0
[0.78.1]: https://github.com/sproutboat/cli/compare/v0.78.0...v0.78.1
[0.78.0]: https://github.com/sproutboat/cli/compare/v0.77.1...v0.78.0
[0.77.1]: https://github.com/sproutboat/cli/compare/v0.77.0...v0.77.1
[0.77.0]: https://github.com/sproutboat/cli/compare/v0.76.0...v0.77.0
[0.76.0]: https://github.com/sproutboat/cli/compare/v0.75.0...v0.76.0
[0.75.0]: https://github.com/sproutboat/cli/compare/v0.74.1...v0.75.0
[0.74.1]: https://github.com/sproutboat/cli/compare/v0.74.0...v0.74.1
[0.74.0]: https://github.com/sproutboat/cli/compare/v0.73.0...v0.74.0
[0.73.0]: https://github.com/sproutboat/cli/compare/v0.72.0...v0.73.0
[0.72.0]: https://github.com/sproutboat/cli/compare/v0.71.0...v0.72.0
[0.71.0]: https://github.com/sproutboat/cli/compare/v0.70.0...v0.71.0
[0.70.0]: https://github.com/sproutboat/cli/compare/v0.69.0...v0.70.0
[0.69.0]: https://github.com/sproutboat/cli/compare/v0.68.0...v0.69.0
[0.68.0]: https://github.com/sproutboat/cli/compare/v0.67.1...v0.68.0
[0.67.1]: https://github.com/sproutboat/cli/compare/v0.67.0...v0.67.1
[0.67.0]: https://github.com/sproutboat/cli/compare/v0.66.0...v0.67.0
[0.66.0]: https://github.com/sproutboat/cli/compare/v0.65.0...v0.66.0
[0.65.0]: https://github.com/sproutboat/cli/compare/v0.64.0...v0.65.0
[0.64.0]: https://github.com/sproutboat/cli/compare/v0.63.0...v0.64.0
[0.63.0]: https://github.com/sproutboat/cli/compare/v0.62.0...v0.63.0
[0.61.0]: https://github.com/sproutboat/cli/compare/v0.60.0...v0.61.0
[0.60.0]: https://github.com/sproutboat/cli/compare/v0.59.1...v0.60.0
[0.59.1]: https://github.com/sproutboat/cli/compare/v0.59.0...v0.59.1
[0.59.0]: https://github.com/sproutboat/cli/compare/v0.58.1...v0.59.0
[0.58.1]: https://github.com/sproutboat/cli/compare/v0.58.0...v0.58.1
[0.58.0]: https://github.com/sproutboat/cli/compare/v0.57.0...v0.58.0
[0.57.0]: https://github.com/sproutboat/cli/compare/v0.56.1...v0.57.0
[0.56.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.55.0...v0.56.0
[0.55.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.54.0...v0.55.0
[0.54.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.53.1...v0.54.0
[0.32.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.31.0...v0.32.0
[0.31.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.30.0...v0.31.0
[0.24.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.23.0...v0.24.0
[0.19.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.12.7...v0.13.0
[0.12.7]: https://github.com/baronunread/sproutboat-cli/compare/v0.12.6...v0.12.7
[0.12.6]: https://github.com/baronunread/sproutboat-cli/compare/v0.12.5...v0.12.6
[0.12.5]: https://github.com/baronunread/sproutboat-cli/compare/v0.12.4...v0.12.5
[0.12.4]: https://github.com/baronunread/sproutboat-cli/compare/v0.12.3...v0.12.4
[0.12.3]: https://github.com/baronunread/sproutboat-cli/compare/v0.12.2...v0.12.3
[0.12.2]: https://github.com/baronunread/sproutboat-cli/compare/v0.12.1...v0.12.2
[0.12.1]: https://github.com/baronunread/sproutboat-cli/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.13...v0.12.0
[0.11.13]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.12...v0.11.13
[0.11.12]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.11...v0.11.12
[0.11.11]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.10...v0.11.11
[0.11.10]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.9...v0.11.10
[0.11.9]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.8...v0.11.9
[0.11.8]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.7...v0.11.8
[0.11.7]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.6...v0.11.7
[0.11.6]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.5...v0.11.6
[0.11.5]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.4...v0.11.5
[0.11.4]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.3...v0.11.4
[0.11.3]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.2...v0.11.3
[0.11.2]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/baronunread/sproutboat-cli/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.10.3...v0.11.0
[0.10.3]: https://github.com/baronunread/sproutboat-cli/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/baronunread/sproutboat-cli/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/baronunread/sproutboat-cli/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/baronunread/sproutboat-cli/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.11...v0.5.0
[0.4.11]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.10...v0.4.11
[0.4.10]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.9...v0.4.10
[0.4.9]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.8...v0.4.9
[0.4.8]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.7...v0.4.8
[0.4.7]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.6...v0.4.7
[0.4.6]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/baronunread/sproutboat-cli/compare/v0.4.0...v0.4.2
[0.4.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/baronunread/sproutboat-cli/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/baronunread/sproutboat-cli/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/baronunread/sproutboat-cli/releases/tag/v0.2.0
