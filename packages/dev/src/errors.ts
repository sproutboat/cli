import { EmitError } from "@sproutboat/emit";
import { PorfforToolchainError } from "@sproutboat/toolchain/a21";
import { DevEngineUnavailable } from "./unavailable.js";
import { UwsUnavailableError, ZigToolchainError } from "./toolchain";

/**
 * The compile or start of a candidate failed for a reason in the Worker or the build, not in the machine. An emit refusal
 * (the Cloud would refuse the same upload) is an `EmitError` instead, with its stable `reason` and `issues`.
 */
export class DevBuildError extends Error {
  readonly stage: "compile" | "start";
  constructor(stage: "compile" | "start", message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DevBuildError";
    this.stage = stage;
  }
}

const COMPILER_FIX = "Install a C compiler (macOS: `xcode-select --install`; Linux: `apt install build-essential`).";
const DOWNLOAD_FIX =
  "Check the network and run again, or install a C compiler, or set SPROUTBOAT_ZIG to a Zig 0.16.0 binary.";

/** A toolchain failure becomes `DevEngineUnavailable` with the fix; anything else in the Worker's own build is a `DevBuildError`. */
export function classifyBuildError(error: Error, stage: "compile" | "start"): Error {
  if (error instanceof EmitError || error instanceof DevEngineUnavailable || error instanceof DevBuildError)
    return error;
  const message = error.message;
  if (error instanceof ZigToolchainError)
    return new DevEngineUnavailable(
      error.kind === "compiler" ? "compiler" : "toolchain",
      message.split("\n")[0]!,
      error.kind === "compiler" ? COMPILER_FIX : DOWNLOAD_FIX,
    );
  if (error instanceof PorfforToolchainError || error instanceof UwsUnavailableError)
    return new DevEngineUnavailable("toolchain", message.split("\n")[0]!, DOWNLOAD_FIX);
  return new DevBuildError(stage, message, { cause: error });
}
