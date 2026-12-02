/** The engine cannot run here. `reason` says which part is missing; `fix` is the one line that repairs it. */
export class DevEngineUnavailable extends Error {
  /**
   * @param {"not-bun" | "platform" | "compiler" | "toolchain"} reason
   * @param {string} problem
   * @param {string} fix
   */
  constructor(reason, problem, fix) {
    super(`${problem} ${fix}`);
    this.name = "DevEngineUnavailable";
    this.reason = reason;
    this.problem = problem;
    this.fix = fix;
  }
}

/** Bumped when `createDevEngine`'s contract breaks, so a caller can say "upgrade" instead of showing a stack trace. */
export const ENGINE_API = 1;

export const NOT_BUN = new DevEngineUnavailable(
  "not-bun",
  "Sproutboat local dev runs on Bun.",
  "Run it with Bun (for example `bun alchemy dev`); Node support is planned.",
);
