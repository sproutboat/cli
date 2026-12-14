import { describe, expect, test } from "bun:test";
import { count, createHostIo, formatHead, formatStep, shortReason, type OutputStyle } from "./host-output";
import { colorWanted } from "./style";

const TTY: OutputStyle = { verbosity: "normal", color: false };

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

  test("the head line and a first-build line use the same symbols and the same column", () => {
    expect(formatHead("hello", "user@box", "main")).toBe("hello → user@box (sproutd main)");
    expect(formatHead("hello", "user@box", undefined)).toBe("hello → user@box");
    expect(formatStep({ mark: "wait", step: "first build", value: "downloading the toolchain" }, TTY)).toBe(
      "… first build      downloading the toolchain",
    );
  });

  test("colour paints the mark and dims a value that went well; without it there is no escape code", () => {
    const line = formatStep({ mark: "fail", step: "built", value: "x" }, { ...TTY, color: true });
    expect(line).toContain("\x1b[31m✗\x1b[0m");
    expect(formatStep({ mark: "ok", step: "built", value: "x" }, { ...TTY, color: true })).toContain("\x1b[2mx\x1b[0m");
    expect(formatStep({ mark: "ok", step: "built", value: "x" }, TTY)).not.toContain("\x1b");
  });

  test("the colour rule: a terminal and no NO_COLOR; a pipe never has colour", () => {
    expect(colorWanted(true, {})).toBe(true);
    expect(colorWanted(true, { NO_COLOR: "1" })).toBe(false);
    expect(colorWanted(true, { NO_COLOR: "" })).toBe(true);
    expect(colorWanted(false, {})).toBe(false);
  });

  test("with NO_COLOR on a terminal the lines carry the symbols and no escape code", () => {
    const style: OutputStyle = { verbosity: "normal", color: colorWanted(true, { NO_COLOR: "1" }) };
    for (const mark of ["ok", "fail", "undo", "warn", "skip", "wait"] as const) {
      const line = formatStep({ mark, step: "built", value: "x" }, style);
      expect(line).not.toContain("\x1b");
      expect(line).toMatch(/^[✓✗↩!…-] built {12}x$/);
    }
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
    io.step("wait", "first build", "downloading the toolchain");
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
    expect(out).toEqual([
      "hello → user@box (sproutd main)",
      "… first build      downloading the toolchain",
      "✓ built            1.0 s",
      "* release",
    ]);
    expect(err).toEqual([
      "! takeover         from kamal",
      "✗ health check     3/3 requests failed",
      "  because",
      "↩ rolled back      serving x",
    ]);
  });

  test("--verbose adds the detail lines", () => {
    expect(run("verbose").out).toContain("a detail");
  });

  test("-q keeps the errors, their why and the final line", () => {
    const { out, err } = run("quiet");
    expect(out).toEqual(["* release"]);
    expect(err).toEqual(["✗ health check     3/3 requests failed", "  because", "↩ rolled back      serving x"]);
  });
});
