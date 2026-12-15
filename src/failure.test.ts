import { describe, expect, test } from "bun:test";
import { describeBinary, thisMachine } from "./binary-kind";
import { formatFailure, wrapLine } from "./failure";
import { cloudNoVersions } from "./deployments-cli";
import { launchFailure } from "./run";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const plain = { color: false };

describe("the failure shape", () => {
  test("what happened, why, then one next command, each on its own line", () => {
    expect(formatFailure({ what: "no app named nosuch", next: "sproutd list" }, plain)).toEqual([
      "✗ no app named nosuch",
      "  next: sproutd list",
    ]);
    expect(formatFailure({ what: "a", why: "b", next: "c" }, plain)).toEqual(["✗ a", "  b", "  next: c"]);
    expect(formatFailure({ what: "just this" }, plain)).toEqual(["✗ just this"]);
  });

  test("only the mark is red, and the paint resets right after it", () => {
    const [line] = formatFailure({ what: "boom", why: "x", next: "y" }, { color: true });
    expect(line).toBe("\x1b[31m✗\x1b[0m boom");
    expect(formatFailure({ what: "boom", why: "x", next: "y" }, { color: true }).slice(1).join("")).not.toContain(
      "\x1b",
    );
  });

  test("a long sentence wraps under 100 columns, the rest of it indented like the block", () => {
    const words = Array.from({ length: 40 }, (_, at) => `word${at}`).join(" ");
    const lines = formatFailure({ what: "short", why: words }, plain);
    expect(lines.length).toBeGreaterThan(2);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(100);
    for (const line of lines.slice(1)) expect(line.startsWith("  ")).toBe(true);
    expect(lines.slice(1).join(" ").replace(/\s+/g, " ").trim()).toBe(words);
  });

  test("wrapLine never splits a word and keeps a word longer than the width whole", () => {
    const long = "x".repeat(120);
    expect(wrapLine(`a ${long} b`, "  ", "  ", 2)).toEqual(["  a", `  ${long}`, "  b"]);
  });

  test("has no emoji and no dash", () => {
    const text = formatFailure(cloudNoVersions("rollback"), plain).join("\n");
    expect(text).not.toMatch(/\p{Extended_Pictographic}|—|–/u);
  });
});

describe("versions and rollback on a Cloud", () => {
  test("each says it is not available, why, and the one command", () => {
    expect(formatFailure(cloudNoVersions("versions"), plain)).toEqual([
      "✗ versions is not available on Sproutboat Cloud",
      "  a Cloud keeps builds, not versions you can re-activate",
      "  next: sproutboat deployments list",
    ]);
    expect(formatFailure(cloudNoVersions("rollback"), plain)).toEqual([
      "✗ rollback is not available on Sproutboat Cloud",
      "  a Cloud keeps builds, not versions; to go back, deploy the code you want live again",
      "  next: sproutboat deploy",
    ]);
  });
});

describe("what a program file is built for", () => {
  const elf = (machine: number) =>
    Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, machine & 255, machine >> 8]);
  const macho = (cpu: number) =>
    Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, cpu & 255, (cpu >> 8) & 255, (cpu >> 16) & 255, (cpu >> 24) & 255]);

  test("ELF and Mach-O headers are told apart by system and architecture", () => {
    expect(describeBinary(elf(0x3e))).toBe("Linux x86-64");
    expect(describeBinary(elf(0xb7))).toBe("Linux arm64");
    expect(describeBinary(macho(0x0100000c))).toBe("macOS arm64");
    expect(describeBinary(macho(0x01000007))).toBe("macOS x86-64");
    expect(describeBinary(Uint8Array.from([0x4d, 0x5a, 0, 0]))).toBe("Windows");
    expect(describeBinary(Uint8Array.from([1, 2, 3, 4]))).toBeUndefined();
    expect(describeBinary(new Uint8Array(0))).toBeUndefined();
  });

  test("this machine is spelled the same way", () => {
    expect(thisMachine("darwin", "arm64")).toBe("macOS arm64");
    expect(thisMachine("linux", "x64")).toBe("Linux x86-64");
  });
});

describe("a binary that will not start", () => {
  let directory: string;
  const header = (machine: number) =>
    Uint8Array.from([
      0x7f,
      0x45,
      0x4c,
      0x46,
      2,
      1,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      2,
      0,
      machine & 255,
      machine >> 8,
      0,
      0,
      0,
      0,
    ]);

  test("a program for another system says what it is and what this machine is", async () => {
    directory = await mkdtemp(join(tmpdir(), "sb-launch-"));
    try {
      await writeFile(join(directory, "hello-app"), header(0x3e));
      const failure = await launchFailure(
        join(directory, "hello-app"),
        Object.assign(new Error("exec format error"), { code: "ENOEXEC" }),
        directory,
      );
      expect(formatFailure(failure, plain)).toEqual([
        `✗ cannot start hello-app: it is a Linux x86-64 program and this machine is ${thisMachine()}`,
        "  next: sproutboat dev",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a file that is not a program says so, a file that is not executable names chmod", async () => {
    directory = await mkdtemp(join(tmpdir(), "sb-launch-"));
    try {
      await writeFile(join(directory, "notes"), "hello");
      expect(
        (
          await launchFailure(
            join(directory, "notes"),
            Object.assign(new Error("exec format error"), { code: "ENOEXEC" }),
            directory,
          )
        ).what,
      ).toBe("cannot start notes: this machine cannot run it");
      expect(
        await launchFailure(
          join(directory, "notes"),
          Object.assign(new Error("permission denied"), { code: "EACCES" }),
          directory,
        ),
      ).toEqual({
        what: "cannot start notes: it is not executable",
        next: "chmod +x notes",
      });
      expect((await launchFailure(join(directory, "notes"), new Error("boom\nsecond line"), directory)).what).toBe(
        "cannot start notes: boom",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
