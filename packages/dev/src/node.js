// The entry a non-Bun runtime resolves: the engine itself needs Bun (Bun.spawn, Bun.serve, bun:sqlite) and ships TypeScript
// with Bun-only imports, so under Node importing this works and using it fails with a typed error that says what to do.
import { DevEngineUnavailable, ENGINE_API, NOT_BUN } from "./unavailable.js";

export { DevEngineUnavailable, ENGINE_API };

export function createDevEngine() {
  return Promise.reject(NOT_BUN);
}

export function checkDevToolchain() {
  return Promise.resolve({
    ok: false,
    problems: [NOT_BUN],
    host: `${process.arch}/${process.platform}`,
  });
}
