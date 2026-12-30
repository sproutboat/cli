/**
 * The CLI's public surface, as data. `main.ts` builds its help + usage strings
 * from this, and `surface.test.ts` renders it to `SURFACE.md` and checks that
 * the command switch, the referenced env vars, and the doc can't drift apart.
 */
import { bold, dim, leaf } from "./style";

export const CLI_NAME = "sproutboat";
export const TAGLINE = "Build and deploy JavaScript handlers as tiny native binaries.";
export const DOCS_URL = "https://sproutboat.com/docs";

export type Group = "Develop" | "Ship" | "Storage" | "Configure" | "Account";

export type Command = {
  name: string;
  /** Other names that run the same command (`secret` for `secrets`, as in Wrangler). */
  aliases?: readonly string[];
  args: string;
  brief?: string;
  group: Group;
  short: string;
  summary: string;
};

/** The storage products, with Wrangler 4's spellings as the primary names: `kv namespace create`, `r2 bucket create`, and
 * `d1 create` and `queues create` flat, as Wrangler has them. The older `kv create`, `r2 create` and `rename` still work as
 * hidden aliases (storage-cli.ts), so neither the help nor the grammar below lists them. */
export type StorageProduct = {
  name: "kv" | "d1" | "r2" | "queues";
  noun: string;
  plural: string;
};

export const STORAGE_PRODUCTS: readonly StorageProduct[] = [
  { name: "kv", noun: "namespace", plural: "KV namespaces" },
  { name: "d1", noun: "database", plural: "D1 databases" },
  { name: "r2", noun: "bucket", plural: "R2 buckets" },
  { name: "queues", noun: "queue", plural: "queues" },
];

/** The verbs the hidden aliases take (`kv create`, `r2 delete`, `d1 rename`, ...). */
export const STORAGE_VERBS = ["list", "create", "info", "rename", "delete"] as const;

const KV_SELECT = "(--binding <BINDING> | --namespace-id <id>) [--local | --remote] [--persist-to <dir>]";
const STORAGE_ARGS = {
  kv: `namespace <create <title> | list | delete (<name> | --namespace-id <id> | --binding <BINDING>) | rename <name> --new-name <new-name>> | key <put <key> [value] [--path <file>] [--ttl <seconds>] [--expiration <timestamp>] [--metadata <json>] | get <key> [--text] | list [--prefix <p>] | delete <key>> ${KV_SELECT} | bulk <put | get | delete [-f, --force]> <file> ${KV_SELECT} | export <namespace> --output <file> [--prefix <p>] [--force]`,
  d1: "<create <name> | list [--json] | info <name> [--json] | delete <name>",
  r2: "bucket <create <name> | list | info <name> [--json] | delete <name>>",
  queues: "<create <name> | list [--json] | info <name> [--json] | delete <name>>",
} satisfies Record<StorageProduct["name"], string>;

const STORAGE_SHORT = {
  kv: "Manage KV namespaces, keys, bulk data and exports",
  d1: "Manage D1 databases, run SQL, export and migrate",
  r2: "Manage R2 buckets, and get, put or delete objects",
  queues: "Manage queues",
} satisfies Record<StorageProduct["name"], string>;

const storageCommands: readonly Command[] = STORAGE_PRODUCTS.map((product) => ({
  name: product.name,
  group: "Storage" as const,
  short: STORAGE_SHORT[product.name],
  args:
    product.name === "kv"
      ? `<${STORAGE_ARGS.kv}>`
      : product.name === "d1"
        ? `${STORAGE_ARGS.d1} | execute <database> (--command <sql> | --file <path>) [--json] [--local | --remote] | export <database> --output <file> [--table <name>] [--no-data | --no-schema] [--local] [--persist-to <dir>] [--json] | migrations <create | list | apply> <database> ...>`
        : product.name === "r2"
          ? `<${STORAGE_ARGS.r2} | object <get <bucket>/<key> [--file <path> | --pipe] | put <bucket>/<key> (--file <path> | --pipe) [--content-type <t>] [--cache-control <v>] ... | delete <bucket>/<key>>>`
          : STORAGE_ARGS.queues,
  brief: "<command>",
  summary: `${product.plural[0].toUpperCase()}${product.plural.slice(1)}, with Wrangler's command names. On Sproutboat Cloud an app's storage is created by \`deploy\` from the bindings in its config, so ${product.name === "kv" ? "`namespace create | list | delete | rename`, `key`, `bulk` and `export`" : "`create`, `list`, `info` and `delete`"} say they are not available on Cloud yet, and what works instead, rather than run. Wrangler flags that Sproutboat does not honour (\`--local\` on \`create\`, \`list\` or \`delete\`, \`--jurisdiction\`, \`--ttl\`, ...) are refused with a reason${product.name === "kv" ? "; `key` and `bulk` take the namespace by `--binding <BINDING>` (a `kv_namespaces` binding of this project) or `--namespace-id <id>`, as in Wrangler, and, like Wrangler 4, act on local dev storage (the files `sproutboat dev` uses in .sproutboat/dev, or `--persist-to <dir>`) unless `--remote`, which says it is not available on a Cloud yet (`--local` is accepted); the namespace has to be a binding of the project in the current directory; they print exactly what Wrangler 4.170.0 prints (raw bytes for `get`, `Value not found`, `{ name, expiration?, metadata? }` from `list`, `Success!` after a bulk write or delete) and exit 1 for a bad argument; a key is deleted without asking, as in Wrangler, and a bulk delete without -f or --force asks in a terminal and goes ahead otherwise" : ""}${product.name === "d1" ? `; \`execute\` runs SQL against the local dev database (.sproutboat/dev/d1/<BINDING>.sqlite) unless --remote, as in Wrangler, and prints exactly what Wrangler 4.170.0 prints: progress lines, then JSON, or a table in a terminal, and with --json only JSON (an error is \`{ "error": { "text" } }\`); \`migrations create <database> <name>\` writes migrations/NNNN_<name>.sql (migrations_dir in sproutboat.jsonc changes the folder), \`migrations list\` shows the ones not applied, and \`migrations apply\` applies them in order, each with its row in the d1_migrations table in one transaction, after a confirmation in a terminal. <database> is the binding name from d1_databases, or the database_name of a wrangler.jsonc entry. --remote needs a Sproutboat Cloud endpoint (app:write to change data, app:read for SELECT only)` : ""}${product.name === "r2" ? "; `object get | put | delete <bucket>/<key>` read and write the objects of a Cloud app's bucket (<bucket> is the binding name from r2_buckets) with Wrangler's flags (--file, --pipe, --content-type, --content-disposition, --content-encoding, --content-language, --cache-control, --expires; `get` without --file writes ./<key>), printing Wrangler 4.170.0's lines (`Creating object ...`, `Upload complete.`), 64 MiB per object, on local dev storage (the files `sproutboat dev` uses, or --persist-to <dir>) unless --remote, as in Wrangler 4 (--local is accepted; <bucket> has to be a binding of the project). A key is 1 to 1024 bytes with no control character, backslash, or empty, . or .. segment, checked before anything is sent. The key needs the data:read grant to get and data:write to put or delete (the error says which it lacks and how to get it)" : ""}${product.name === "queues" ? "; consumers deliver in batches with retries, and stop after 5 attempts" : ""}.`,
}));

export const resolveCommand = (name: string): string =>
  COMMANDS.find((c) => c.name === name || c.aliases?.includes(name))?.name ?? name;

export const COMMANDS: readonly Command[] = [
  {
    name: "init",
    group: "Develop",
    short: "Scaffold a new project",
    args: "[name] [--template <name>] [--list-templates] [--git | --no-git] [--install | --no-install] [-y, --yes] [--verbose | -q]",
    brief: "[name]",
    summary:
      "Scaffold a project in ./<name> (the last path segment is the app's name), with the shape of `npm create cloudflare`. Without --template it writes sproutboat.jsonc, src/index.js and package.json (sproutboat devDependency, dev, deploy and check scripts). `--template <name>` writes a starter instead, standard Workers TypeScript with tests, a README and a current worker-configuration.d.ts: realtime-room (a chat room on Durable Objects and hibernating WebSockets), api-d1 (a JSON API on D1 with migrations and validation), site-api (a static site and its API in one Worker) or jobs (a cron trigger, a queue and KV); `--list-templates` prints them with their descriptions. In a terminal it asks for the template, the directory, whether to install dependencies and whether to use git (both default to yes); `-y` takes every default without asking, and anywhere else nothing runs that a flag did not ask for. `--install` runs the project's package manager (npm, pnpm, yarn or bun, by lockfile, else the tool that launched the CLI); `--git` runs `git init` and makes a first commit, and does nothing inside an existing repository. It never overwrites a file. It ends with `✓ created <name>` and a `next:` line with the commands to run the project; to ship it, log in once with `sproutboat login`, then run the project's deploy script (`<package manager> run deploy`). `--verbose` adds the template and the project path, and `-q` prints only errors and the final line.",
  },
  {
    name: "check",
    group: "Develop",
    short: "Validate the config and entry point",
    args: "[project-dir] [--allow-legacy-env] [--verbose | -q]",
    brief: "[project-dir]",
    summary:
      "Validate the config and entry point without building. With a wrangler.jsonc it is an error when the handler (or a relative module it imports) reads `env` as a global, the sproutboat.jsonc style: a Workers handler takes env as its second argument and awaits its bindings. --allow-legacy-env turns that error back into a warning, for a false positive. --verbose adds the project config path, and `-q` prints only errors and the `✓ checked` line.",
  },
  {
    name: "types",
    group: "Develop",
    short: "Write worker-configuration.d.ts for your editor",
    args: "[path] [--env-interface <name>] [--strict-vars[=false]] [--include-runtime[=false]] [--include-env[=false]] [--check] [--verbose | -q]",
    brief: "[path]",
    summary:
      "Generate the project's `Env` as TypeScript from the config (wrangler.jsonc, wrangler.toml or the legacy sproutboat.jsonc), like `wrangler types`; `secrets.required` (of the `--env` asked for) gives the `string` entries for secrets: the file is worker-configuration.d.ts unless <path> names another; it declares `interface Env` (and `Cloudflare.Env`, which `import { env } from \"cloudflare:workers\"` reads) with a type per binding, literal types for vars (--strict-vars=false makes them `string`), and a Durable Object binding typed with its class when the entry is TypeScript. It references the runtime types shipped with the CLI (--include-runtime=false leaves that out, for a project that brings its own) instead of copying them in, and there is no --include-main-module. Type a handler as `export default { ... } satisfies ExportedHandler<Env>`. --check exits 1 when the file is missing or out of date, by the hash in its first lines. KV, D1, R2, Durable Object and Fetcher types follow the compatibility date, as the runtime does. `dev` and `deploy` refresh the default file when it was written by a plain `sproutboat types` and the config has moved on; they leave one made with other flags alone. A positional that is an existing directory is still read as the project directory. The file earlier releases wrote, sproutboat-env.d.ts, is removed when it is still as generated. --verbose adds the file's path, and `-q` prints only errors and the final line.",
  },
  {
    name: "dev",
    group: "Develop",
    short: "Run the app locally, rebuilding on save",
    args: "[project-dir] [--port <n>] [--ip <address>] [--no-watch] [-e, --env <name>] [--env-file <file>]... [--verbose | -q]",
    brief: "[project-dir]",
    summary:
      "Run the project on this machine with local storage, rebuilding on save. It listens on 127.0.0.1 unless `--ip` names another address (`--ip 0.0.0.0` is reachable from other machines on the network, as in Wrangler). Secrets come from .dev.vars or the .env files (never both), as in Wrangler; a declared secret with no value is a warning. With `secrets` in a wrangler.jsonc (`secrets.required`, per environment, not inherited; `secrets: {}` counts, as in Wrangler), only the required names (and a name that overrides a var) are read from the files, the process environment is read in the .env branch (not with .dev.vars) and a non-empty value there beats the file's, and a missing one warns 'Missing required secrets: ...' (dev still starts), as `wrangler dev` does; with CLOUDFLARE_INCLUDE_PROCESS_ENV=true and no `secrets`, the process value of a declared name beats the file's too. The runtime's own 'Porffor native fetch server listening on ...' line is hidden by default and shown dim under --verbose; `-q` prints only errors and the final `✓ running` line.",
  },
  {
    name: "run",
    group: "Develop",
    short: "Launch a built standalone binary",
    args: "[project-dir] [--binary <file>] [--env-file <file>]... [--port <n>] [--data-dir <dir>] [--require <NAME,...>] [--check]",
    brief: "[project-dir]",
    summary:
      "Launch a standalone binary with its port, data directory and declared secrets supplied at launch, never baked in. Precedence: --port/--data-dir, then the --env-file files (later overrides earlier), then the environment. A missing declared secret fails the launch, like wrangler deploy; --check validates without starting.",
  },
  {
    name: "build",
    group: "Develop",
    short: "Compile the app to a native binary",
    args: "[project-dir] [--target host|linux-x64|linux-arm64|sproutd] [--standalone] [--release] [--deploy-files] [--emit-only] [--out <dir>] [--kit <dir|version>] [--arch x64|arm64] [--sproutd <dir> --generation <dir>] [--verbose | -q]",
    brief: "[project-dir]",
    summary:
      "Compile the app to a native binary (Porffor + Zig), cross-compiled for Linux x64 by default. `--target host` builds for this machine instead, to run locally, not deployable. `--standalone` emits one executable carrying its own bindings, with SQLite compiled in (about 7 MB for a small app on Linux x64) and no separate storage process; add `--target linux-arm64` for an aarch64 box (the default is `linux-x64`) and `--deploy-files` to write a Dockerfile, a systemd socket and service, a fly.toml and a push script beside it. `--release` makes a standalone build the full `-flto -O3` one to publish; without it the link skips LTO (1.5 to 2x faster cold, ~90 MB link memory instead of 1.1 to 1.6 GB, fewer requests per second); `SPROUTBOAT_RELEASE=1` does the same, and a non-standalone build is always the release build. `--emit-only` stops after writing `.sproutboat/porffor-units/<shape>/sprout.generated.js`, the module Porffor would compile, and prints its path: every check still runs, nothing is compiled. `--target sproutd` builds for `sproutd serve`: it compiles the module with the sproutd compile kit (`--kit <dir | version>`, or SPROUTBOAT_SPROUTD_KIT: a version is downloaded from the release, checked against its .sha256 and cached; operators can still use a checkout with `--sproutd <checkout> --generation <dir>`) and writes the folder `sproutd serve <dir>` reads, `--out <dir>` (default `dist`), for a Linux x86-64 server unless `--arch arm64` asks for an arm64 one (`--arch` takes `x64` or `arm64`, and `x86_64`, `amd64` and `aarch64` too; the default stays x64 whatever machine builds it; arm64 needs sproutd 2026.12.18 or later, whose release has the arm64 kit, and an older version is refused; a kit directory builds for the architecture its manifest names, and `--arch` must agree with it): `module.so`, your wrangler.jsonc as it is, and `build.json` (the binding names compiled in, and which vars are read from the wrangler file at serve time). String `vars` are not compiled in: sproutd reads them from the wrangler file when it starts, so a changed var is a redeploy of the same module; a var that is not a string, and every binding name (KV, D1, R2, queues, Durable Objects), is compiled in and needs a new build to change. Secrets go in `.dev.vars` or `secrets.env` beside `module.so`; a build never writes them. It refuses `--env`, and a config that is not wrangler.json or wrangler.jsonc, except that with a kit a wrangler.toml works too (the kit writes its JSON copy into the folder as wrangler.jsonc). A first build that downloads Zig prints `… first build      downloading the toolchain` once; `-q` leaves it out and `--verbose` adds the URL, size and cache path.",
  },
  {
    name: "toolchain",
    group: "Develop",
    short: "Check the compiler toolchain",
    args: "doctor [--json]",
    brief: "doctor",
    summary:
      "Report the selected compiler inputs, cache locations, overrides, and host prerequisites without downloading or compiling anything.",
  },

  {
    name: "deploy",
    group: "Ship",
    short: "Build the app and publish it",
    args: "[project-dir] [--dry-run] [--no-wait] [--allow-legacy-env] [--api-url <url>] [--account <team>] [--module <file.so>] [--sproutd <dir> --generation <dir>] [--secrets-file <file>] [--prepare-out <dir>] [--host <user@box> [--build box|local] [--kit <dir | version>] [--force] [--probe-path <path>]] [--verbose | -q]",
    brief: "[project-dir]",
    summary:
      "Build, print the report, upload, wait until the URL serves. The control plane skips an upload that matches the live artifact byte-for-byte. --dry-run stops before upload; --no-wait skips the health check. With a wrangler.jsonc, a handler that reads `env` as a global (the sproutboat.jsonc style) is refused before anything is built or uploaded, as `check` refuses it: take env as the handler's second argument and await the bindings, or pass --allow-legacy-env for a false positive. On a Sproutboat Cloud endpoint (the default, https://dash.sproutboat.com) it prints a head line and one status line per step (✓ bundled, ✓ uploaded, … building, ✓ built, ✓ live), bundles the project, uploads the source by sha256 (skipped when unchanged) and the assets by hash, has the Cloud build it (Ctrl-C cancels the build), waits for a host to apply the generation the build wrote and prints https://<app>.<team>.sproutboat.app (the platform name; `workers_dev: false` in the config takes it out of the app's routes, as in Wrangler); --verbose adds the route reasoning, compat note, hashes, bindings and build log lines, -q prints only errors and the last line, --no-wait returns once the build is accepted and prints /v1/builds/<id>, and --dry-run prints the plan without uploading. --module and --sproutd with --generation are the operator paths (an uploaded or locally compiled module, refused for team keys); regular deploys do not need them. On the Cloud, `services` in the config (wrangler.jsonc, or the legacy sproutboat.jsonc) become service bindings to the team's Cloud apps of those names (each must be deployed first; compatibility_date 2026-11-18 or later; an app cannot bind itself), resolved before anything is uploaded; files the worker reads through env.ASSETS (assets.binding, or run_sprout_first) are kept in the module while they fit under about 1 MiB, and past that the worker reads them from the Cloud's asset store with compatibility_date 2026-11-22 or later (an older date warns that env.ASSETS.fetch will not find them); --secrets-file <file> (.dev.vars or .env format, or a JSON object of strings; an empty value is a value, as in Wrangler) sets those secrets once the build is ready (and cannot be combined with --no-wait), and a deploy never removes secrets it does not name (manage them with `secrets`); `secrets.required` in a wrangler.jsonc (per environment) lists the secrets the app cannot run without, as in Wrangler: a deploy where one is neither stored on the app nor in --secrets-file stops before anything is built or uploaded ('The following required secrets have not been set: ...'; a first deploy can only supply them with --secrets-file), the Cloud refuses the same deploy for a Git push or the API, and the list rides in the spec so the Cloud also refuses to delete a required secret until a deploy no longer lists it (--dry-run never fails on it, it only warns, as in Wrangler; the legacy sproutboat.jsonc `secrets` list stays a warning); logged out in a terminal it starts the login, with no terminal it needs SPROUTBOAT_API_TOKEN. --prepare-out <dir> does everything a Cloud deploy does before its first network call and writes it to <dir> (sprout.generated.js, build.json, spec.json with service bindings by name (and workers_dev: false when the config says so), assets/manifest.json and assets/blobs/<sha256>) instead of uploading: no login, no network; the Cloud's builder runs it for a Git deploy. --host <user@box> deploys to your own server instead, over your own ssh (your config, keys and jump hosts; nothing is stored, and there is no root and no setup command): the box is the one `sproutd service install` set up (see docs/deploy-host.md). It checks the box first and stops before building or copying anything on a box that is not Linux x86-64 or arm64 ('sproutd runs on Linux x86-64 and arm64 only'), a box without the service, a daemon too old to reload one app, or an app another tool owns; then it builds the app on the box by default (it bundles the handler here, sends the project to <sproutd>/builds/<name>/, runs `sproutd build` there with the box's own Bun and kit under `systemd-run --user --scope -p MemoryMax=<cap>` and a box-wide build lock, and fills releases/<time>/ itself), so there is no toolchain to install on your machine, and falls back to building locally, with the kit of the box's sproutd version for the box's architecture (an arm64 box gets the arm64 kit, and a --kit version from before 2026.12.18 is refused for it), when the box cannot compile: a serve-only install (`sproutd` installed with --no-bun), less than about 1.5 GiB of free memory (or a cgroup limit under it), no systemd-run, an assets-only project or an assets folder inside dist/, or a compile the box killed with a signal (143 or 137); a compile that sproutd refuses (exit 1 or 2) fails with that exit code and no fallback. The status line says which side built (`✓ built on box · 6.8 s` or `✓ built locally · 7.6 s`) and one `! build on box` line says why it fell back. --build box forces the box (an error that says why when it cannot compile) and --build local forces this machine; --kit builds locally with that kit (it cannot be combined with --build box). A rollback only relinks a release that was built already, so it has no --build. A local build copies releases/<time>/ into <apps>/<name>/ over a tar stream, switches the current link by rename, reloads that one app through the operator API and waits for the verdict. It prints one status line per step (✓ built, ✓ copied, ✓ health check, ✓ live) and, when the new version fails, '✗ health check' and '↩ rolled back' with the release that serves again (exit 1). --verbose adds the detail (the box, the build report with the kit path, folder, files, module size and sha256, and the copy); -q prints only errors and the last line; -v is the version, as everywhere. Piped output has the same text and symbols without colour, and NO_COLOR turns the colour off on a terminal. A first build says `… first build      downloading the toolchain` while the kit or its Zig is fetched (on the box, the first `sproutd build` there downloads about 455 MB of Zig and needs outbound access; the default install needs `unzip` for Bun). The daemon judges a new version on its first requests, so the CLI sends up to 5 itself to <name>.localhost (or the app's first route host) at --probe-path (default /); --no-wait skips that and the wait. The last 5 releases are kept. Each app records who deployed it in <apps>/<name>/.owner (cli, or alchemy:...): a deploy to an app another tool owns stops, and --force takes it over. A per-app lock (flock, held by the ssh session, freed when the client dies) stops two deploys of one app at once. Secrets are never copied: they live in <apps>/<name>/secrets.env on the box, outside the releases, and a deploy checks that every name in `secrets.required` is there (names only, never values). --host cannot be combined with --api-url, --profile, --account, --env, --module, --sproutd, --generation, --prepare-out or --secrets-file, and dev has no --host.",
  },
  {
    name: "deployments",
    group: "Ship",
    short: "List deployments, show what is live, follow a build",
    args: "<list | status | tail <id>> [--json] [--api-url <url>] [--account <team>]",
    brief: "<list | status | tail>",
    summary:
      "The deployments of the project in this directory. `list` shows the 10 most recent, newest first, with the live one marked; `status` shows what is live and whether a host applied it; both take --json. On a Cloud endpoint a deployment is a build: `tail <id>` follows it server-side (its log, then its end state), from its first line, so a deploy that was detached with Ctrl-C can be picked up again; Ctrl-C stops following and never cancels the build.",
  },
  {
    name: "versions",
    group: "Ship",
    short: "List or view versions (not on Cloud yet)",
    args: "<list | view <version-id>> [project-dir] [--api-url <url>]",
    brief: "<list | view>",
    summary:
      "List the project's deployed versions, or show one version's artifact and bindings. A Sproutboat Cloud has no version history yet, so the command says so and points to `deployments list`.",
  },
  {
    name: "rollback",
    group: "Ship",
    short: "Re-activate a previous version (not on Cloud yet)",
    args: "<version-id> [project-dir] [--api-url <url>] | --host <user@box> [project-dir] [--to <release>] [--list] [--force] [--no-wait] [--probe-path <path>] [--verbose | -q]",
    brief: "<version-id>",
    summary:
      "Re-activate a previous version. A Sproutboat Cloud cannot roll back yet (a build's assets are not kept once the next deploy is live), so the command says so; to go back, check out the code you want live and deploy it again. With --host <user@box> it works on your own server: it relinks current to the release before the live one (--to <release> names another, --list prints the releases, the live one marked), reloads the app and prints the same status lines as deploy --host (✓ relinked, ✓ health check, ✓ live), with --verbose and -q working the same; if the daemon rejects the release it goes back to the one that served (↩ restored) and exits 1. It stops on an app another tool owns unless --force.",
  },
  {
    name: "tail",
    group: "Ship",
    short: "Stream live requests, logs and exceptions",
    args: "[project-dir] [--format pretty|json] [--status ok|error|<code>|5xx] [--method GET,POST] [--sampling-rate <0..1>] [--search <text>] [--outcome <name>] [--recent [--lines <n>]] [--name <project>] [--account <team>] [--file <log|-> [--lines <n>] [--no-follow]] [--api-url <url>]",
    brief: "[project-dir]",
    summary:
      "Stream live request events, console output and exceptions (like wrangler tail). On a Cloud endpoint it follows the app's live events (a request, a line the app printed and an error are separate events: the host cannot tell which request printed a line, so lines have no level), reconnecting after the server's 10-minute session cap, and needs the logs:read permission (developers up; the CLI's login key has it). The request address has no query string and the values of the app's secrets (8 characters or more) are replaced by [redacted]. --recent prints the last 100 lines the app's host still holds (--lines <n>, up to 1000), oldest first, each with the local time the host stored it where the host records one (lines stored before its update have none, and print as they are), no levels; the host keeps up to about 16 MiB or 7 days of output and Sproutboat stores none of it (--sprout is the same). --name <project> and --account <team> work outside the project's directory. Filters (--status ok|error|<code>|5xx, --method, --outcome, --sampling-rate, --search) apply to request events; lines and errors always pass them, --search applies to every event. --header, --ip and --version-id of wrangler tail are not supported. --file follows the JSON records a standalone binary writes with SB_LOG=json (no login needed).",
  },

  {
    name: "delete",
    group: "Ship",
    short: "Delete the app and all its versions",
    args: "[project-dir] [--name <project>] [--account <team>] [--force | --yes | -y] [--api-url <url>]",
    brief: "[project-dir]",
    summary:
      "Delete the project and its routes, as `wrangler delete` does. On the Cloud it asks first (default no) and --force, -f, --yes or -y skip the question (without a terminal one of them is required). On the Cloud it deletes the app of the project (or --name) from the team, which frees its slot at once; a key with only app:delete_own may delete only the apps that key created.",
  },

  ...storageCommands,

  {
    name: "domains",
    group: "Configure",
    short: "Attach custom domains",
    args: "<list | add <host> | verify <host> | delete <host>> [project-dir] [--api-url <url>] [--account <team>]",
    brief: "<list | add | verify | delete>",
    summary:
      "List the project's domains, or attach one (TXT-verified). On the Cloud a domain belongs to the team: `add <host>` claims a hostname and prints the TXT record to publish, `verify <host>` has the Cloud look it up through two public resolvers, `delete <host>` releases it (refused while an app routes it). Once verified, route the name from the project (it needs the domain:write permission, so an Owner or Admin) and its certificate is ordered at the first visit. `list` shows the app's routes and the team's domains. Deploys keep every route they did not add.",
  },
  {
    name: "secrets",
    aliases: ["secret"],
    group: "Configure",
    short: "Manage encrypted secrets",
    args: "<list | put <NAME> [--value <value>] | delete <NAME> | bulk [file.json | file.env]> [project-dir] [--no-deploy] [--api-url <url>] [--account <team>]",
    brief: "<list | put | delete | bulk>",
    summary:
      'Manage encrypted project secrets (read as env.NAME); `secret` is the same command, as in Wrangler. `put` reads the value from stdin unless --value is given, so it stays out of shell history. `bulk` takes the file of `wrangler secret bulk`: JSON {"NAME": "value", "OLD": null} (null deletes) or a .env file, from the file or stdin, at most 100 entries. On a Cloud endpoint secrets are per app and independent of deploys: put, delete and bulk act on the deployed app, and by default wait for a host to apply them as a new version of the running module (like wrangler secret, which deploys at once); --no-deploy returns as soon as the change is stored. Permissions secret:write and secret:list; an app that is not deployed yet says to deploy first or pass --secrets-file on the first deploy. A secret the live version lists in `secrets.required` cannot be deleted (the Cloud answers 409; deploy a version without it in the config first).',
  },
  {
    name: "login",
    group: "Account",
    short: "Sign in",
    args: "[--api-url <url>] [--token <token>] [--account <team>] [--insecure-storage]",
    brief: "",
    summary:
      "Sign in, as the profile named by --profile (the first login makes `default`). On the Cloud: the device-code flow (RFC 8628), which prints a code and a link, opens the browser when it can, and stores an account API key named `CLI on <hostname> (<4 chars>)` (hostname cut to 18 characters: the Cloud allows 32 for the whole name) for the team you approve (--account preselects it). The key goes into the OS keychain (Bun.secrets, service `sproutboat-cli`, item `<endpoint host>/<team>`); when no keychain is available it is saved in plain text in logins.json with a warning, and --insecure-storage chooses that file on purpose. Only profile names, endpoints and key metadata stay in logins.json; an earlier CLI (0.77.1 or earlier) never sees it, so log in again with the earlier CLI if you must use one: that makes its own separate login and key.",
  },
  {
    name: "logout",
    group: "Account",
    short: "Forget the stored credential",
    args: "[--api-url <url>] [--account <team>]",
    brief: "",
    summary:
      "Forget the stored credential of the profile in use, or for <url>, removing its keychain item and metadata. On the Cloud it also revokes the key on the server (the default team, or --account).",
  },
  {
    name: "whoami",
    group: "Account",
    short: "Show the profile and account you use",
    args: "[--api-url <url>] [--account <team>]",
    brief: "",
    summary:
      "Show the profile and endpoint in use, each stored team's role and key name, where the key is stored (OS keychain with its item, plain file with its path, or the environment) and the account or team the credential belongs to (exits 1 when not logged in or the key is rejected).",
  },
  {
    name: "profile",
    group: "Account",
    short: "List login profiles or pick the default",
    args: "<list | use <name> | team <slug>>",
    brief: "<list | use | team>",
    summary:
      "A profile is an endpoint, its stored teams and a default team. `list` shows name, endpoint, teams and where the keys live (keychain or plain file), and marks the default profile; `use <name>` makes another profile the default, and `team <slug>` sets that profile's default team so a command with several stored teams stops asking. `login --profile <name>` creates one, and `--profile <name>` or SPROUTBOAT_PROFILE picks one for a single command.",
  },
  {
    name: "complete",
    group: "Account",
    short: "Print a shell completion script",
    args: "[bash | zsh | fish]",
    brief: "[shell]",
    summary: "Print a shell completion script for the top-level commands (defaults to $SHELL).",
  },
];

export type EnvVar = { name: string; purpose: string };

export const ENV_VARS: readonly EnvVar[] = [
  {
    name: "CLOUDFLARE_ENV",
    purpose:
      "The environment to use from wrangler.jsonc (env.<name>), like Wrangler, from the shell or the .env files in the folder you start the CLI in; --env wins. The app is named <name>-<env> unless the environment sets its own name.",
  },
  {
    name: "SPROUTBOAT_LIMITS_MEMORY_MB",
    purpose: "Memory limit of the deployed app, 8 to 4096 MB. Overrides limits.memory_mb in sproutboat.settings.jsonc.",
  },
  {
    name: "SPROUTBOAT_LIMITS_WALL_MS",
    purpose: "Wall-time limit per request, 100 to 600000 ms. Overrides limits.wall_ms in sproutboat.settings.jsonc.",
  },
  {
    name: "SPROUTBOAT_LIMITS_STORAGE_MB",
    purpose: "Storage limit of the app, 1 to 1048576 MB. Overrides limits.storage_mb in sproutboat.settings.jsonc.",
  },
  {
    name: "SPROUTBOAT_API_URL",
    purpose:
      "Control-plane URL, the same as --api-url (which wins). Never taken from a project's .env: a command that talks to the Cloud stops when it is set there and not in the shell. Overrides the active profile's endpoint; it must match SPROUTBOAT_PROFILE when both are set.",
  },
  {
    name: "SPROUTBOAT_PROFILE",
    purpose:
      "Stored login profile to use, like --profile (which wins). Its endpoint and credential apply unless --api-url or SPROUTBOAT_API_TOKEN overrides them. Also read from .env.",
  },
  {
    name: "SPROUTBOAT_API_TOKEN",
    purpose:
      "API token (an account API key on the Cloud), like CLOUDFLARE_API_TOKEN. Always wins over the stored login; use it in CI. Also read from .env; the shell wins.",
  },
  {
    name: "SPROUTBOAT_TOKEN",
    purpose: "Older name for SPROUTBOAT_API_TOKEN; SPROUTBOAT_API_TOKEN wins when both are set.",
  },
  {
    name: "SPROUTBOAT_ACCOUNT",
    purpose:
      "Cloud team (its URL name) a deploy targets, like account_id. Overridden by --account and the account field of sproutboat.jsonc. Also read from .env.",
  },
  {
    name: "SPROUTBOAT_SPROUTD",
    purpose:
      "Operators only: sproutd checkout whose compile-app turns the app into a Cloud module (same as --sproutd). Regular deploys are built by the Cloud and do not need it.",
  },
  { name: "SPROUTBOAT_GENERATION", purpose: "Built sproutd generation to compile against (same as --generation)." },
  {
    name: "SPROUTBOAT_SPROUTD_KIT",
    purpose:
      "Sproutd compile kit for `build --target sproutd`: a directory, or a date version the CLI downloads and verifies (same as --kit).",
  },
  {
    name: "SPROUTBOAT_KIT_BUN",
    purpose:
      "Bun binary to run the sproutd compile kit with. By default the kit runs on the Bun its generation was built with (1.4.5 for every release so far): a `bun` on PATH or the CLI's own Bun of that version, else that Bun downloaded once (checked against its sha256) into the kit cache. A kit refuses modules compiled on another Bun (abi: commonFunctions).",
  },
  {
    name: "SPROUTBOAT_ZIG",
    purpose:
      "Path to a Zig binary to use instead of downloading the pinned one (a standalone build; a kit build reads SPROUTD_ZIG).",
  },
  {
    name: "SPROUTBOAT_ZIG_URL",
    purpose:
      "URL to download the pinned Zig tarball from, instead of a Zig community mirror: http(s):// or file:// for an offline machine. The sha256 is still enforced.",
  },
  {
    name: "SPROUTBOAT_UWS_TARBALL",
    purpose:
      "Path to a uWebSockets source tarball to seed the Porffor cache with, instead of the one vendored in the package. Both targets are seeded from it.",
  },
  {
    name: "CC",
    purpose:
      "C compiler for a host build (default `cc` if present, else the pinned Zig cross-compiler targeting this host, downloaded on first use).",
  },
  {
    name: "CXX",
    purpose:
      "C++ compiler for a host build's native-fetch link step (default `c++` if present, else the pinned Zig cross-compiler targeting this host, downloaded on first use).",
  },
  {
    name: "AR",
    purpose: "Archiver used to assemble uSockets.a for a host build (default `ar` if present, else Zig's).",
  },
  {
    name: "SPROUTBOAT_PORFFOR_CHANNEL",
    purpose:
      "Porffor channel for standalone builds: `alpha-28` (the default, and the only one). `alpha-19`, `alpha-21`, `alpha-22`, `alpha-23`, `alpha-24`, `alpha-25`, `alpha-26` and `alpha-27` are errors that say they are no longer supported.",
  },
  {
    name: "SPROUTBOAT_RELEASE",
    purpose: "Same as `build --standalone --release`: link with LTO. Any value but empty, `0` or `false` turns it on.",
  },
  {
    name: "SPROUTBOAT_FLTO",
    purpose: "Overrides link-time optimization on alpha 22 builds: `1` turns it on, `0` turns it off.",
  },
  {
    name: "SPROUTBOAT_TOOLCHAIN_CACHE",
    purpose: "Managed Porffor and compiler cache root (default ~/.cache/sproutboat).",
  },
  {
    name: "SPROUTBOAT_PORFFOR_DIR",
    purpose: "Contributor override for an existing Porffor source checkout. Required files are validated before use.",
  },
  {
    name: "SPROUTBOAT_BUILD_UWS_FROM_SOURCE",
    purpose: "Set to 1 to explicitly allow the contributor-only Git and Make uWebSockets fallback.",
  },
  {
    name: "SPROUTBOAT_CLI_VERSION",
    purpose: "CLI version embedded by the release executable build. Not normally set by users.",
  },
  {
    name: "SPROUTBOAT_VARS_JSON",
    purpose:
      "JSON object of baked `vars` (identifier -> string), read by the wrapper when generating the sprout module.",
  },
  {
    name: "SPROUTBOAT_BINDINGS_JSON",
    purpose: "The artifact's bindings.json, read by the wrapper to emit the `__sbInstallBindings` line.",
  },
  {
    name: "SPROUTBOAT_CONFIG_DIR",
    purpose:
      "Directory for logins.json, never taken from a project's .env (default ~/Library/Preferences/sproutboat on macOS, ~/.config/sproutboat elsewhere; the old macOS place is still read).",
  },
  {
    name: "SPROUTBOAT_AUTH_USE_KEYRING",
    purpose:
      "Where login saves a key, read on every call and above every other choice: false saves it in the plain file logins.json on purpose, with no warning; true requires the OS keychain and fails with a next step when none is available (no plain-file fallback); unset keeps the default, the keychain with the plain file as the fallback (and its warning). For CI use SPROUTBOAT_API_TOKEN instead of logging in.",
  },
  {
    name: "SPROUTBOAT_INSECURE_STORAGE",
    purpose:
      "When set to a truthy value, saves keys in plain text in logins.json instead of the OS keychain (same as login --insecure-storage, and the same as SPROUTBOAT_AUTH_USE_KEYRING=false); SPROUTBOAT_AUTH_USE_KEYRING wins when both are set.",
  },
  {
    name: "NO_COLOR",
    purpose:
      "When set, disables coloured terminal output (https://no-color.org). Output is also plain whenever stdout is not a TTY.",
  },
  {
    name: "SPROUTBOAT_NO_UPDATE_CHECK",
    purpose: "When set, skips the once-a-day npm check for a newer `sproutboat` release (also skipped when CI is set).",
  },
  { name: "XDG_CONFIG_HOME", purpose: "Base for the default config dir when SPROUTBOAT_CONFIG_DIR is unset." },
  { name: "SHELL", purpose: "Picks the default shell for `complete` with no argument (bash/zsh/fish)." },
  { name: "PORFFOR_VERSION", purpose: "Override the Porffor identity string recorded in the manifest." },
  {
    name: "SB_BROKER_PORT",
    purpose:
      "Loopback port of the binding broker, read by the compiled sprout at runtime (set by the control plane, or by `src/broker.ts` for local runs).",
  },
  {
    name: "SB_BROKER_TOKEN",
    purpose:
      "Per-deployment auth token the sprout sends on every broker frame, and the broker sends back on scheduled/queue triggers (paired with SB_BROKER_PORT).",
  },
  {
    name: "SB_SPROUT_URL",
    purpose:
      "http://127.0.0.1:<PORT> of the sprout; when set, `src/broker.ts` runs the cron scheduler and queue consumer and delivers triggers to it.",
  },
  {
    name: "SB_DATA_DIR",
    purpose:
      "Where a standalone binary keeps store.sqlite and d1/ (#15). Read by the sprout itself in an embedded build; defaults to ./<name>.data.",
  },
  {
    name: "SPROUTBOAT_DATA",
    purpose:
      "Data directory for a standalone binary, after --data and SB_DATA_DIR, before the ./<name>.data default (#15).",
  },
  {
    name: "SB_CA_BUNDLE",
    purpose:
      "PEM bundle of extra certificate authorities a standalone binary should trust, on top of the compiled-in Mozilla root set (#15). Adds trust; nothing disables verification.",
  },
  {
    name: "SB_FETCH_MAX_BYTES",
    purpose:
      "Largest outbound `fetch()` response body a sprout will read, in bytes (default 33554432). The size is the remote host's choice and the body is held whole, so this is the ceiling that stops one upstream exhausting memory.",
  },
  {
    name: "SB_REQUEST_BODY_MAX",
    purpose:
      "Largest inbound request body the runtime accepts, in bytes. From compatibility date 2026-10-27 bodies stream and the default is 104857600 (100 MiB); before it the body is held whole and the default is 1048576. A larger Content-Length is refused with 413 before the handler runs; a chunked body that grows past it closes the connection.",
  },
  {
    name: "SB_EXTRA_CFLAGS",
    purpose:
      "Flags added to Porffor's native-fetch compile step, set by the build so inline C can include BearSSL's header (#15).",
  },
  {
    name: "SB_EXTRA_LINK",
    purpose:
      "Objects to add to Porffor's native-fetch link line, set by the build so a standalone binary links SQLite and BearSSL (#15).",
  },
];

const GROUP_ORDER: readonly Group[] = ["Develop", "Ship", "Storage", "Configure", "Account"];

export function usageLine(): string {
  const parts = COMMANDS.map((c) => (c.args ? `${c.name} ${c.args}` : c.name));
  return `usage: ${CLI_NAME} <${parts.join(" | ")}>`;
}

export type GlobalFlag = { flags: string; purpose: string; type: string };

export const GLOBAL_FLAGS: readonly GlobalFlag[] = [
  { flags: "-c, --config", purpose: "Path to the project's config file", type: "string" },
  { flags: "    --cwd", purpose: "Run as if sproutboat was started in this directory", type: "string" },
  {
    flags: "-e, --env",
    purpose:
      "Environment: selects env.<name> in the wrangler file (CLOUDFLARE_ENV does the same) and, for `dev`, the .dev.vars.<name> and .env.<name> files",
    type: "string",
  },
  {
    flags: "    --env-file",
    purpose: "Path to an .env file to load; repeat it, and later files override earlier ones",
    type: "array",
  },
  { flags: "-h, --help", purpose: "Show help", type: "boolean" },
  {
    flags: "    --profile",
    purpose: "Use a stored login profile (default: SPROUTBOAT_PROFILE, else the active profile)",
    type: "string",
  },
  { flags: "-v, --version", purpose: "Show version number", type: "boolean" },
];

export function helpText(): string {
  const invocations = COMMANDS.map((c) => `${c.name} ${c.brief ?? c.args}`.trim());
  const width = Math.max(...invocations.map((s) => s.length));
  const lines: string[] = [`${bold(CLI_NAME)}: ${TAGLINE}`, "", leaf("USAGE"), `  ${CLI_NAME} <command> [options]`];

  for (const group of GROUP_ORDER) {
    lines.push("", leaf(group.toUpperCase()));
    for (const command of COMMANDS.filter((c) => c.group === group)) {
      const invocation = `${command.name} ${command.brief ?? command.args}`.trim();
      lines.push(`  ${invocation.padEnd(width)}  ${command.short}`);
    }
  }

  const flagWidth = Math.max(...GLOBAL_FLAGS.map((flag) => flag.flags.length));
  lines.push("", leaf("GLOBAL FLAGS"));
  for (const flag of GLOBAL_FLAGS) lines.push(`  ${flag.flags.padEnd(flagWidth)}  ${flag.purpose}  [${flag.type}]`);

  lines.push("", dim(`Run \`${CLI_NAME} <command> --help\` for a command's options.`), dim(`Docs: ${DOCS_URL}`));
  return lines.join("\n");
}
