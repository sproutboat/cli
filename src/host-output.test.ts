import { describe, expect, test } from "bun:test";
import { count, createHostIo, formatHead, formatStep, shortReason, type OutputStyle } from "./host-output";

const TTY: OutputStyle = { verbosity: "normal", symbols: true, color: false };
const PIPE: OutputStyle = { verbosity: "normal", symbols: false, color: false };

describe("a status line", () => {
  test("a symbol, the step padded to one column, then the value", () => {
    expect(formatStep({ mark: "ok", step: "built", value: "7.6 s" }, TTY)).toBe("✓ built            7.6 s");
    expect(formatStep({ mark: "fail", step: "health check", value: "3/3 requests failed" }, TTY)).toBe(
      "✗ health check     3/3 requests failed",
    );
    expect(formatStep({ mark: "undo", step: "rolled back", value: "serving 20261214T104720Z" }, TTY)).toBe(
      "↩ rolled back      serving 20261214T104720Z",
    );
    expect(formatStep({ mark: "ok", step: "live", value: "20261214T104736Z" }, TTY)).toBe(
      "✓ live             20261214T104736Z",
    );
  });

  test("every value starts in the same column, whatever the step", () => {
    const columns = ["built", "copied", "health check", "rolled back", "live", "no rollback"].map((step) =>
      formatStep({ mark: "ok", step, value: "x" }, TTY).indexOf("x"),
    );
    expect(new Set(columns).size).toBe(1);
  });

  test("a step with no value has no trailing space, and a long step still leaves a gap", () => {
    expect(formatStep({ mark: "ok", step: "built" }, TTY)).toBe("✓ built");
    expect(formatStep({ mark: "ok", step: "a step name that is long", value: "v" }, TTY)).toBe(
      "✓ a step name that is long v",
    );
  });

  test("piped, the marks are plain words in a fixed column and the arrow is ASCII", () => {
    expect(formatStep({ mark: "ok", step: "built", value: "7.6 s" }, PIPE)).toBe("ok   built            7.6 s");
    expect(formatStep({ mark: "fail", step: "health check", value: "3/3 requests failed" }, PIPE)).toBe(
      "FAIL health check     3/3 requests failed",
    );
    expect(formatStep({ mark: "undo", step: "rolled back", value: "x" }, PIPE)).toStartWith("undo rolled back");
    expect(formatHead("hello", "user@box", "main", PIPE)).toBe("hello -> user@box (sproutd main)");
    expect(formatHead("hello", "user@box", "main", TTY)).toBe("hello → user@box (sproutd main)");
    expect(formatHead("hello", "user@box", undefined, TTY)).toBe("hello → user@box");
  });

  test("colour paints the mark and dims a value that went well; without it there is no escape code", () => {
    const line = formatStep({ mark: "fail", step: "built", value: "x" }, { ...TTY, color: true });
    expect(line).toContain("\x1b[31m✗\x1b[0m");
    expect(formatStep({ mark: "ok", step: "built", value: "x" }, { ...TTY, color: true })).toContain("\x1b[2mx\x1b[0m");
    expect(formatStep({ mark: "ok", step: "built", value: "x" }, TTY)).not.toContain("\x1b");
  });
});

describe("the daemon's reason, shortened", () => {
  test("the counts become n/m and the timing goes", () => {
    expect(shortReason("3 of the first 3 requests failed, 0 s after the deploy")).toBe("3/3 requests failed");
    expect(shortReason("3 of the first 5 requests failed, 1.5 s after the deploy")).toBe("3/5 requests failed");
  });

  test("any other reason stays as the daemon said it, minus the timing", () => {
    expect(shortReason("the daemon serves a instead of b")).toBe("the daemon serves a instead of b");
    expect(shortReason("the module crashed, 2 s after the deploy")).toBe("the module crashed");
  });
});

test("one release, two releases", () => {
  expect(count(0, "release")).toBe("0 releases");
  expect(count(1, "release")).toBe("1 release");
  expect(count(2, "release")).toBe("2 releases");
});

describe("what each verbosity lets through", () => {
  const run = (verbosity: OutputStyle["verbosity"]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io = createHostIo({ ...TTY, verbosity }, { out: (l) => out.push(l), err: (l) => err.push(l) });
    io.head("hello", "user@box", "main");
    io.detail("a detail");
    io.step("ok", "built", "1.0 s");
    io.step("warn", "takeover", "from kamal");
    io.step("fail", "health check", "3/3 requests failed");
    io.why("because");
    io.step("undo", "rolled back", "serving x", { final: true });
    io.list("* release");
    return { out, err };
  };

  test("the default prints every step and no detail; failures, warnings and the why go to stderr", () => {
    const { out, err } = run("normal");
    expect(out).toEqual(["hello → user@box (sproutd main)", "✓ built            1.0 s", "* release"]);
    expect(err).toEqual([
      "! takeover         from kamal",
      "✗ health check     3/3 requests failed",
      "  because",
      "↩ rolled back      serving x",
    ]);
  });

  test("-v adds the detail lines", () => {
    expect(run("verbose").out).toContain("a detail");
  });

  test("-q keeps the errors, their why and the final line", () => {
    const { out, err } = run("quiet");
    expect(out).toEqual(["* release"]);
    expect(err).toEqual(["✗ health check     3/3 requests failed", "  because", "↩ rolled back      serving x"]);
  });
});
