export type DevUnavailableReason = "not-bun" | "platform" | "compiler" | "toolchain";

export class DevEngineUnavailable extends Error {
  readonly reason: DevUnavailableReason;
  readonly problem: string;
  readonly fix: string;
  constructor(reason: DevUnavailableReason, problem: string, fix: string);
}

export const ENGINE_API: 1;
export const NOT_BUN: DevEngineUnavailable;
