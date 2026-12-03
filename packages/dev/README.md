# @sproutboat/dev

Sproutboat's local dev engine as a library. It serves a Worker on the same emitter, Porffor compiler and runtime the
Sproutboat Cloud uses, from the "modules plus Cloudflare metadata" an upload carries. `sproutboat dev` is a thin
wrapper over the same code.

**Bun only for now.** The engine needs `Bun.spawn`, `Bun.serve` and `bun:sqlite`. Under Node, importing the package
works and `createDevEngine()` rejects with a `DevEngineUnavailable` (`reason: "not-bun"`) that says to run with Bun.
Node support is the next stage. macOS and Linux, arm64 and x64.

```ts
import { createDevEngine } from "@sproutboat/dev";

const engine = await createDevEngine({
  stateDir: ".alchemy/local/sproutboat", // KV, D1, R2, Durable Objects and queues; kept between runs
  buildDir: ".alchemy/local/sproutboat-build", // compile units and candidate binaries; one engine per directory
  log: (event) => console.log(event), // progress, warnings, toolchain downloads, each worker's stdout and stderr
});

const worker = await engine.serve({
  name: "hello",
  modules: [{ name: "index.js", type: "esm", content: source }],
  metadata: { main_module: "index.js", compatibility_date: "2026-11-25", bindings: [] },
  secrets: { TOKEN: "value" },
  port: 0, // 0 or absent: pick a free port
});
worker.url; // stable across updates

await worker.update({ modules: next, metadata }); // make-before-break; on a bad build the old one keeps serving
await engine.close(); // stops every worker and everything the engine started
```

## What it guarantees

- **No process-wide side effects.** No `process.exit`, no signal handlers, no console output, no fixed paths. It
  kills only the sprout processes it spawned.
- **The Cloud's checks.** `serve` and `update` run `emitForCloud`, so an upload the Cloud would refuse is refused here
  with the same `EmitError` (`reason`, `issues`). The compatibility date may not be in the future, and a Cloudflare
  date below the floor builds as the floor.
- **Typed errors, never a fallback.** A missing toolchain is a `DevEngineUnavailable` with `reason` (`not-bun`,
  `platform`, `compiler`, `toolchain`) and a one-line `fix`. A failed compile is a `DevBuildError`. There is no
  fallback to workerd or to Cloudflare's local runtime. A call the engine cannot serve is a `DevEngineError` with a
  `code`: `invalid-name`, `name-in-use`, `engine-closed`, `worker-stopped` or `port-in-use`.
- **`checkDevToolchain()`** reports the same problems without downloading or compiling anything.

## Resources pinned by id, and `.dev.vars`

- **`engine.resourceFile(id)`** is the SQLite file behind a KV namespace, D1 database or R2 bucket that a Worker pins (`namespace_id`, `id`, `bucket_name`). A host applies D1 migrations to it; the broker opens the same file. The engine makes an id file-safe (`dev:abc` becomes `dev~3a~abc`; `pinnedResourceId` and `resourceFile(stateDir, id)` are exported for a host without an engine).
- **`resolveDevVars`** reads `.dev.vars` or the `.env` files by Wrangler's rules, the same code `sproutboat dev` uses. It returns names and values for the host to pass as `secrets`; warnings never carry a value.

## What it needs on the machine

A C compiler (`cc` and `ar`; on macOS `xcode-select --install`) or, on Linux, nothing: the first compile downloads the
pinned Zig into `~/.cache/sproutboat` (override with `SPROUTBOAT_TOOLCHAIN_CACHE`) and says so through `log`. Porffor is
vendored by `@sproutboat/toolchain` and unpacked offline.

## State, processes and stopping

- **State is per worker.** Each worker has its own broker and its own `<stateDir>/workers/<name>/` (Durable Object
  storage and alarms, bare KV, D1 and R2 bindings), so two workers with a same-named Durable Object class never share
  objects or steal each other's alarms. Resources pinned by id (a KV `namespace_id`, a D1 `database_id`, an R2 bucket, a
  queue) live in `<stateDir>/resources/` and are shared by the workers that name the same id, as on Cloudflare. Names
  become directory names one-to-one (`App` and `app` are different workers and different directories, also on macOS).
- **The sprout gets a minimal environment** (`PATH`, `HOME`, `TMPDIR`, `LANG`, plus its port and broker settings), not
  this process's. Vars are baked into the build and secrets come from the broker, so nothing else is needed.
- **`stop()` and `close()` wait for the sprout process to exit** and for its files to be removed; the name is free only
  then. `stop()` aborts an update whose compile is still in the Porffor render; a C build already started (it runs in
  `@sproutboat/toolchain`, which takes no signal) finishes first.
- **If the host process is killed without `stop()`, its sprouts keep running** (a child is not tied to its parent).
  Stop workers on your way out; a leftover sprout is only the binary and its loopback ports, and `kill` on its PID
  ends it.

## Known issues

- **A sprout listens on all interfaces, with a toolchain older than 0.32.** The uWebSockets shim in `@sproutboat/toolchain`
  (`uws-shim.cpp`) took no host before 0.32, so the sprout's private port (the one the proxy forwards to) was reachable
  from the network, not only from loopback. From 0.32 the shim binds 127.0.0.1 unless `SB_HOST` says otherwise, and
  the engine does not set it. The proxy's own `host` is honoured. With an older toolchain, do not run the engine on an
  untrusted network.

## Differences from the Cloud

Dev compiles for this machine at `-O0` with the broker transport. The Cloud compiles linux at `-O3` with the embedded
transport. Each worker has its own broker and its own state under `stateDir`. Service bindings, Cloudflare-style
static assets and local D1 and Queue helpers are later stages.

## Internal entry points

`./host`, `./candidate`, `./log`, `./compile`, `./toolchain`, `./targets`, `./bearssl` and `./identity` are what the
`sproutboat` CLI builds on. They are not a stable API.
