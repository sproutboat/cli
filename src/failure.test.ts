import { describe, expect, test } from "bun:test";
import { describeBinary, thisMachine } from "./binary-kind";
import {
  deleteNeedsConfirmation,
  formatFailure,
  formatUsageError,
  messageFailure,
  missingConfig,
  missingConfigFile,
  refusedGivenKey,
  wrapLine,
} from "./failure";
import {
  domainNotAddedFailure,
  domainNotOwnedFailure,
  domainRefusedFailure,
  domainVerifyFailure,
  routesNotDeployedFailure,
} from "./cloud-domains";
import { secretNotFoundFailure, secretsNotDeployedFailure, secretsPermissionFailure } from "./cloud-secrets";
import { cloudNoVersions } from "./deployments-cli";
import { devFailure } from "./dev";
import { launchFailure } from "./run";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const plain = { color: false };

describe("usage errors", () => {
  test("the usage line is indented under the wrapped what, under 100 columns", () => {
    expect(
      formatUsageError(
        "build: --verbose and -q cannot be used together: one adds detail, the other removes it",
        "build [project-dir] [--target host|linux-x64|linux-arm64|sproutd] [--standalone] [--release] [--deploy-files] [--emit-only] [--out <dir>] [--kit <dir|version>] [--sproutd <dir> --generation <dir>] [--verbose | -q]",
        plain,
      ),
    ).toEqual([
      "✗ build: --verbose and -q cannot be used together: one adds detail, the other removes it",
      "  usage: sproutboat build [project-dir] [--target host|linux-x64|linux-arm64|sproutd] [--standalone]",
      "         [--release] [--deploy-files] [--emit-only] [--out <dir>] [--kit <dir|version>] [--sproutd",
      "         <dir> --generation <dir>] [--verbose | -q]",
    ]);
  });

  test("GLOBAL_USAGE is split across lines under 100 columns", async () => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "--api-url"], {
      env: { ...process.env, NO_COLOR: "1", SPROUTBOAT_NO_UPDATE_CHECK: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(2);
    expect(stderr).toBe(
      [
        "✗ --api-url needs a value",
        "  usage: sproutboat <command> [-c, --config <file>] [--cwd <dir>] [-e, --env <name>]",
        "         [--env-file <file>]... [--profile <name>] [--api-url <url>] [-v, --version]",
        "",
      ].join("\n"),
    );
    for (const line of stderr.trimEnd().split("\n")) expect(line.length).toBeLessThanOrEqual(100);
  });

  test("colour paints the mark red and the usage lines dim only", () => {
    const lines = formatUsageError("bad flag", "build [project-dir]", { color: true });
    expect(lines).toEqual(["\x1b[31m✗\x1b[0m bad flag", "\x1b[2m  usage: sproutboat build [project-dir]\x1b[0m"]);
  });
});

describe("the remaining error shapes", () => {
  test("bad project directory and a missing --config file", () => {
    expect(formatFailure(missingConfig("/nonexistent/dir"), plain)).toEqual([
      "✗ no wrangler.jsonc found in /nonexistent/dir",
      "  looked for wrangler.json, wrangler.jsonc, wrangler.toml and sproutboat.jsonc here and in the",
      "  parent directories",
      "  next: sproutboat init",
    ]);
    expect(formatFailure(missingConfigFile("/work/app/wrangler.jsonc"), plain)).toEqual([
      "✗ no config file at /work/app/wrangler.jsonc",
      "  next: sproutboat init",
    ]);
  });

  test("bad config error wraps under 100 columns", () => {
    const lines = formatFailure(
      messageFailure(
        'wrangler.jsonc: name "BAD name!!" is not an app name here: the Cloud takes 3 to 51 characters, lowercase letters, digits and "-" (Wrangler allows more, such as "_" and 63 characters). Keep the file as it is and set "name" in sproutboat.settings.jsonc to the app name you want on Sproutboat.',
      ),
      plain,
    );
    expect(lines).toEqual([
      '✗ wrangler.jsonc: name "BAD name!!" is not an app name here: the Cloud takes 3 to 51 characters,',
      '  lowercase letters, digits and "-" (Wrangler allows more, such as "_" and 63 characters). Keep the',
      '  file as it is and set "name" in sproutboat.settings.jsonc to the app name you want on Sproutboat.',
    ]);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(100);
  });

  test("bundler error: what was bundled, then the bundler's detail", () => {
    expect(formatFailure(messageFailure("could not bundle src/index.ts:\n  Unexpected ;"), plain)).toEqual([
      "✗ could not bundle src/index.ts",
      "  Unexpected ;",
    ]);
  });

  test("domains failures: not deployed, invalid name, verify with the record, not owned", () => {
    expect(formatFailure(routesNotDeployedFailure("hello"), plain)).toEqual([
      "✗ hello is not deployed yet, so it has no routes",
      "  next: sproutboat deploy",
    ]);
    expect(formatFailure(domainRefusedFailure({ error: "not a valid hostname" }, 400), plain)).toEqual([
      "✗ Not a valid hostname",
    ]);
    expect(formatFailure(domainNotAddedFailure("app.example.com"), plain)).toEqual([
      "✗ app.example.com is not added yet",
      "  next: sproutboat domains add app.example.com",
    ]);
    expect(
      formatFailure(
        domainVerifyFailure("app.example.com", { error: "the TXT record is not there yet" }, 400, {
          type: "TXT",
          name: "_sproutboat-challenge.app.example.com",
          value: "sproutboat-verify=tok-app.example.com",
        }),
        plain,
      ),
    ).toEqual([
      "✗ The TXT record is not there yet",
      '  Expected: TXT  _sproutboat-challenge.app.example.com  "sproutboat-verify=tok-app.example.com" ·',
      "  DNS can take a few minutes to spread",
      "  next: sproutboat domains verify app.example.com",
    ]);
    expect(formatFailure(domainNotOwnedFailure("app.example.com"), plain)).toEqual([
      "✗ app.example.com is not one of this team's domains",
      "  next: sproutboat domains list",
    ]);
  });

  test("secrets failures: not deployed, no such secret, missing permission", () => {
    expect(formatFailure(secretsNotDeployedFailure("hello"), plain)).toEqual([
      "✗ hello is not deployed yet, so it has nowhere to keep secrets",
      "  to set them on the first deploy, pass --secrets-file <file>",
      "  next: sproutboat deploy",
    ]);
    expect(formatFailure(secretNotFoundFailure("hello", "NOPE"), plain)).toEqual([
      "✗ hello has no secret named NOPE",
      "  next: sproutboat secrets list",
    ]);
    expect(formatFailure(secretsPermissionFailure("secret:list"), plain)).toEqual([
      "✗ this key lacks the secret:list permission",
      "  ask a team Owner or Admin, or use a key that has it",
      "  next: sproutboat whoami",
    ]);
  });

  test("delete without a terminal names the thing and the force command", () => {
    expect(formatFailure(deleteNeedsConfirmation("hello-app"), plain)).toEqual([
      '✗ this permanently deletes "hello-app", its routes and its data',
      "  re-run with --force (or -y) to confirm",
      "  next: sproutboat delete --force",
    ]);
  });

  test("login --token refused says the key you gave was refused, with the host", () => {
    expect(formatFailure(refusedGivenKey("dash.sproutboat.com"), plain)).toEqual([
      "✗ the key you gave was refused by dash.sproutboat.com",
      "  it was revoked or has expired",
      "  next: sproutboat login",
    ]);
  });

  test("dev candidate exiting before ready prints a failure, not a stack trace", () => {
    expect(formatFailure(devFailure(new Error("candidate sprout exited before becoming ready")), plain)).toEqual([
      "✗ candidate sprout exited before becoming ready",
      "  the app stopped before it started listening; its output above says why",
      "  next: sproutboat dev",
    ]);
    expect(formatFailure(devFailure(new Error("candidate sprout did not become ready within 3s")), plain)).toEqual([
      "✗ candidate sprout did not become ready within 3s",
      "  it did not start listening on its port within 3 seconds",
      "  next: sproutboat dev",
    ]);
  });
});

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
