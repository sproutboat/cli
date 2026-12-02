// Moved to @sproutboat/dev (the dev engine owns the host build). This shim keeps every `./compile` importer working.
export * from "@sproutboat/dev/compile";

/**
 * How the CLI runs Porffor's ESM launcher. The compiled `sproutboat` binary is not a general-purpose `bun`: it answers to a
 * private `__porffor` mode (see `main.ts`). From source it is plain `bun`. The engine package cannot tell its consumers apart,
 * so the CLI says it here and passes it as `compileSprout`'s `launch`.
 */
export const PORFFOR_LAUNCH: string[] = import.meta.url.includes("/$bunfs/")
  ? [process.execPath, "__porffor"]
  : [process.execPath];
