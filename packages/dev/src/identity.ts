import { resolve } from "node:path";

/** The files whose bytes feed a build's identity: the CLI hashes them (with its own) into the compile cache key, so a change to the integration code never reuses an older binary. */
export function integrationSourceFiles(): string[] {
  return ["compile.ts", "bearssl.ts", "toolchain.ts", "app-unit.ts", "split-c.ts", "unit-build.ts"].map((file) =>
    resolve(import.meta.dir, file),
  );
}
