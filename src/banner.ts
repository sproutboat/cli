import { painter } from "./style";

/** none: nothing extra; line: the version line opens the command; daily: the update notice, at most once a day. */
export type BannerPlan = "none" | "line" | "daily";

export type Surface = {
  stdoutIsTty: boolean;
  stderrIsTty: boolean;
  env: Record<string, string | undefined>;
};

const INTERACTIVE = new Set(["login", "init"]);
const DATA = new Set(["kv", "d1", "r2", "queues", "tail", "run", "dev", "complete"]);
const SCRIPT_FLAGS = new Set(["--json", "-q", "--quiet"]);

/** What a command prints besides its own output: only a person at a terminal gets anything, and data commands never do. */
export function bannerPlan(command: string, args: readonly string[], surface: Surface): BannerPlan {
  if (!surface.stdoutIsTty || !surface.stderrIsTty || surface.env.CI) return "none";
  if (args.some((arg) => SCRIPT_FLAGS.has(arg))) return "none";
  if (command === "init" && args.includes("--list-templates")) return "none";
  if (INTERACTIVE.has(command)) return "line";
  if (DATA.has(command)) return "none";
  return "daily";
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A notice that was shown less than a day ago stays quiet. */
export function noticeDue(notifiedAt: number | undefined, now: number): boolean {
  return notifiedAt === undefined || now - notifiedAt >= DAY_MS;
}

export type LineStyle = { color: boolean };

/** `sproutboat 0.77.0`, or `sproutboat 0.77.0 (update available 0.78.0)` with only the new version in green. */
export function versionLine(version: string, latest: string | undefined, style: LineStyle): string {
  const paint = painter(style.color);
  const name = `${paint("1")("sproutboat")} ${paint("2")(version)}`;
  return latest === undefined
    ? name
    : `${name} ${paint("2")("(update available")} ${paint("32")(latest)}${paint("2")(")")}`;
}

/** The version line and, when an update exists, how to apply it. */
export function bannerLines(version: string, latest: string | undefined, hint: string, style: LineStyle): string[] {
  const line = versionLine(version, latest, style);
  return latest === undefined ? [line] : [line, painter(style.color)("2")(`  update: ${hint}`)];
}

export type BannerDeps = {
  version: string;
  plan: BannerPlan;
  style: LineStyle;
  hint: string;
  write: (line: string) => void;
  latest: () => Promise<string | undefined>;
  notifiedAt: () => Promise<number | undefined>;
  markNotified: (at: number) => Promise<void>;
  now: () => number;
};

export type Banner = {
  /** Start of a command: the version line for an interactive one, the daily notice for the rest. */
  open(): Promise<void>;
  /** Before a question: the version line, once, unless the plan is none. */
  beforePrompt(): Promise<void>;
};

export function createBanner(deps: BannerDeps): Banner {
  let printed = false;
  const print = async (): Promise<void> => {
    printed = true;
    const latest = await deps.latest();
    for (const line of bannerLines(deps.version, latest, deps.hint, deps.style)) deps.write(line);
    if (latest !== undefined) await deps.markNotified(deps.now());
  };
  return {
    open: async () => {
      if (printed || deps.plan === "none") return;
      if (deps.plan === "line") return print();
      const latest = await deps.latest();
      if (latest !== undefined && noticeDue(await deps.notifiedAt(), deps.now())) await print();
    },
    beforePrompt: async () => {
      if (printed || deps.plan === "none") return;
      await print();
    },
  };
}
