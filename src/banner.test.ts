import { describe, expect, test } from "bun:test";
import { bannerLines, bannerPlan, createBanner, noticeDue, versionLine, type BannerDeps, type Surface } from "./banner";

const terminal: Surface = { stdoutIsTty: true, stderrIsTty: true, env: {} };
const plain = { color: false };
const HOUR = 60 * 60 * 1000;

describe("the version line", () => {
  test("is the name and the version", () => {
    expect(versionLine("0.77.0", undefined, plain)).toBe("sproutboat 0.77.0");
  });

  test("carries an available update as a tag", () => {
    expect(versionLine("0.77.0", "0.78.0", plain)).toBe("sproutboat 0.77.0 (update available 0.78.0)");
  });

  test("only the new version is green, and every paint resets right after its words", () => {
    const line = versionLine("0.77.0", "0.78.0", { color: true });
    expect(line).toBe(
      "\x1b[1msproutboat\x1b[0m \x1b[2m0.77.0\x1b[0m \x1b[2m(update available\x1b[0m \x1b[32m0.78.0\x1b[0m\x1b[2m)\x1b[0m",
    );
    expect(line).not.toContain("\x1b[31m");
  });

  test("has no emoji and no dash", () => {
    const text = bannerLines("0.77.0", "0.78.0", "npm i -g sproutboat@latest", plain).join("\n");
    expect(text).not.toMatch(/\p{Extended_Pictographic}|—|–/u);
  });
});

describe("the lines under a banner", () => {
  test("an update adds one dim line with the command for how this copy was installed", () => {
    expect(bannerLines("0.77.0", "0.78.0", "npm i -g sproutboat@latest", plain)).toEqual([
      "sproutboat 0.77.0 (update available 0.78.0)",
      "  update: npm i -g sproutboat@latest",
    ]);
    expect(bannerLines("0.77.0", "0.78.0", "npm i -g sproutboat@latest", { color: true })[1]).toBe(
      "\x1b[2m  update: npm i -g sproutboat@latest\x1b[0m",
    );
  });

  test("without an update the version line is alone", () => {
    expect(bannerLines("0.77.0", undefined, "npm i -g sproutboat@latest", plain)).toEqual(["sproutboat 0.77.0"]);
  });
});

describe("which commands get a banner", () => {
  test("login and init open with the version line", () => {
    expect(bannerPlan("login", [], terminal)).toBe("line");
    expect(bannerPlan("init", ["demo"], terminal)).toBe("line");
  });

  test("commands that print a report get the notice at most once a day", () => {
    for (const command of ["deploy", "build", "check", "types", "whoami", "logout", "profile", "delete", "secrets"])
      expect(bannerPlan(command, [], terminal)).toBe("daily");
  });

  test("data commands print nothing extra", () => {
    for (const command of ["kv", "d1", "r2", "queues", "tail", "run", "dev", "complete"])
      expect(bannerPlan(command, [], terminal)).toBe("none");
    expect(bannerPlan("init", ["--list-templates"], terminal)).toBe("none");
  });

  test("--json, -q and --quiet print nothing extra", () => {
    for (const flag of ["--json", "-q", "--quiet"]) {
      expect(bannerPlan("login", [flag], terminal)).toBe("none");
      expect(bannerPlan("deploy", [flag], terminal)).toBe("none");
    }
  });

  test("a pipe on either stream, or CI, gets nothing at all", () => {
    expect(bannerPlan("login", [], { ...terminal, stdoutIsTty: false })).toBe("none");
    expect(bannerPlan("login", [], { ...terminal, stderrIsTty: false })).toBe("none");
    expect(bannerPlan("deploy", [], { ...terminal, env: { CI: "true" } })).toBe("none");
  });
});

describe("the daily rule", () => {
  test("a notice never shown is due, one shown an hour ago is not, one shown a day ago is", () => {
    expect(noticeDue(undefined, 1_000_000_000)).toBe(true);
    expect(noticeDue(1_000_000_000 - HOUR, 1_000_000_000)).toBe(false);
    expect(noticeDue(1_000_000_000 - 24 * HOUR, 1_000_000_000)).toBe(true);
  });
});

function fake(over: Partial<BannerDeps> & { notified?: number | undefined } = {}) {
  const lines: string[] = [];
  const marked: number[] = [];
  const deps: BannerDeps = {
    version: "0.77.0",
    plan: "daily",
    style: plain,
    hint: "npm i -g sproutboat@latest",
    write: (line) => void lines.push(line),
    latest: async () => "0.78.0",
    notifiedAt: async () => over.notified,
    markNotified: async (at) => void marked.push(at),
    now: () => 5_000_000_000,
    ...over,
  };
  return { banner: createBanner(deps), lines, marked };
}

describe("the banner in a command", () => {
  test("an interactive command always opens with the version line, tagged when an update exists", async () => {
    const { banner, lines, marked } = fake({ plan: "line" });
    await banner.open();
    expect(lines).toEqual(["sproutboat 0.77.0 (update available 0.78.0)", "  update: npm i -g sproutboat@latest"]);
    expect(marked).toEqual([5_000_000_000]);
  });

  test("an interactive command on the latest version prints the bare line and records nothing", async () => {
    const { banner, lines, marked } = fake({ plan: "line", latest: async () => undefined });
    await banner.open();
    expect(lines).toEqual(["sproutboat 0.77.0"]);
    expect(marked).toEqual([]);
  });

  test("another command prints the notice when no update has been announced today", async () => {
    const { banner, lines } = fake();
    await banner.open();
    expect(lines).toHaveLength(2);
  });

  test("another command stays quiet when the notice was shown less than a day ago", async () => {
    const { banner, lines, marked } = fake({ notified: 5_000_000_000 - HOUR });
    await banner.open();
    expect(lines).toEqual([]);
    expect(marked).toEqual([]);
  });

  test("another command prints no line at all when there is no update", async () => {
    const { banner, lines } = fake({ latest: async () => undefined });
    await banner.open();
    expect(lines).toEqual([]);
  });

  test("a plan of none prints nothing, not even before a prompt", async () => {
    const { banner, lines } = fake({ plan: "none" });
    await banner.open();
    await banner.beforePrompt();
    expect(lines).toEqual([]);
  });

  test("a question opens with the version line even when the daily notice is not due, and only once", async () => {
    const { banner, lines } = fake({ notified: 5_000_000_000 - HOUR });
    await banner.open();
    await banner.beforePrompt();
    await banner.beforePrompt();
    expect(lines.filter((line) => line.startsWith("sproutboat"))).toHaveLength(1);
  });

  test("a notice already printed is not printed again before a question", async () => {
    const { banner, lines } = fake();
    await banner.open();
    await banner.beforePrompt();
    expect(lines).toHaveLength(2);
  });
});
