import { DevEngineUnavailable, NOT_BUN } from "./unavailable.js";
import { inspectToolchain, type ToolchainDoctor } from "./toolchain";

export type DevToolchainReport = {
  ok: boolean;
  /** Every reason the engine cannot run here, each with its one-line fix. Empty when `ok`. */
  problems: DevEngineUnavailable[];
  host: string;
  /** What `sproutboat doctor` reads; absent only when the host is not supported. */
  toolchain?: ToolchainDoctor;
};

const SUPPORTED_PLATFORMS = ["darwin", "linux"];
const SUPPORTED_ARCHS = ["arm64", "x64"];

/** Whether this machine can compile and run a dev worker. Looks only: it never downloads or compiles anything. */
export async function checkDevToolchain(): Promise<DevToolchainReport> {
  const host = `${process.arch}/${process.platform}`;
  if (!("Bun" in globalThis))
    return {
      ok: false,
      host,
      problems: [NOT_BUN],
    };
  if (!SUPPORTED_PLATFORMS.includes(process.platform) || !SUPPORTED_ARCHS.includes(process.arch))
    return {
      ok: false,
      host,
      problems: [
        new DevEngineUnavailable(
          "platform",
          `Sproutboat local dev runs on macOS and Linux, arm64 and x64; this is ${process.platform}-${process.arch}.`,
          "Use a supported machine, or develop against the Cloud.",
        ),
      ],
    };
  const toolchain = inspectToolchain();
  const problems: DevEngineUnavailable[] = [];
  const { cc, ar, tar, xcrun, sdk } = toolchain.prerequisites;
  if (process.platform === "darwin" && (!cc || !ar || !xcrun || !sdk))
    problems.push(
      new DevEngineUnavailable(
        "compiler",
        "Sproutboat compiles your Worker to native code and needs a C compiler.",
        "Run `xcode-select --install`.",
      ),
    );
  if (!tar)
    problems.push(
      new DevEngineUnavailable(
        "toolchain",
        "Sproutboat unpacks its toolchain with tar and found none on the PATH.",
        "Install tar with xz support (for example `apt install tar xz-utils`).",
      ),
    );
  return { ok: problems.length === 0, host, problems, toolchain };
}
