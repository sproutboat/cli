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
  fallback to workerd or to Cloudflare's local runtime.
- **`checkDevToolchain()`** reports the same problems without downloading or compiling anything.

## What it needs on the machine

A C compiler (`cc` and `ar`; on macOS `xcode-select --install`) or, on Linux, nothing: the first compile downloads the
pinned Zig into `~/.cache/sproutboat` (override with `SPROUTBOAT_TOOLCHAIN_CACHE`) and says so through `log`. Porffor is
vendored by `@sproutboat/toolchain` and unpacked offline.

## Differences from the Cloud

Dev compiles for this machine at `-O0` with the broker transport. The Cloud compiles linux at `-O3` with the embedded
transport. Each worker has its own broker (state is shared through `stateDir`). Service bindings, Cloudflare-style
static assets and local D1 and Queue helpers are later stages.

## Internal entry points

`./host`, `./candidate`, `./log`, `./compile`, `./toolchain`, `./targets`, `./bearssl` and `./identity` are what the
`sproutboat` CLI builds on. They are not a stable API.
