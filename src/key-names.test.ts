import { describe, expect, test } from "bun:test";
import { cutCodeUnits, displayKeyName, formatKeyHostname, KEY_NAME_MAX, randomSuffix } from "./key-names";

/** The name the Cloud builds from the hostname we send (sproutboat-cloud src/device.ts). */
const cloudKeyName = (hostname: string) => `CLI on ${hostname}`;

describe("unique key names", () => {
  test("format: hostname (4 chars)", () => {
    expect(formatKeyHostname("macbook-air.local", "4k7f")).toBe("macbook-air.local (4k7f)");
    expect(cloudKeyName(formatKeyHostname("macbook-air.local", "4k7f"))).toBe("CLI on macbook-air.local (4k7f)");
  });

  test("the host is cut at 18 code units, so the Cloud's key name stays within 32", () => {
    expect(formatKeyHostname("a".repeat(60), "abcd")).toBe(`${"a".repeat(18)} (abcd)`);
    expect(cloudKeyName(formatKeyHostname("a".repeat(60), "abcd"))).toHaveLength(KEY_NAME_MAX);
    expect(formatKeyHostname("my-very-long-host .local", "abcd")).toBe("my-very-long-host (abcd)");
  });

  test("an empty or blank host becomes cli; control characters and runs of spaces are folded as the Cloud does", () => {
    expect(formatKeyHostname("", "abcd")).toBe("cli (abcd)");
    expect(formatKeyHostname(" \t\n ", "abcd")).toBe("cli (abcd)");
    expect(formatKeyHostname(" box\u0000\u0007one   two ", "abcd")).toBe("box one two (abcd)");
  });

  test("multi-byte hosts are cut by code units and never split a surrogate pair", () => {
    expect(cutCodeUnits("ab😀cd", 3)).toBe("ab");
    expect(cutCodeUnits("ab😀cd", 4)).toBe("ab😀");
    const straddling = `${"x".repeat(17)}😀tail`;
    expect(formatKeyHostname(straddling, "abcd")).toBe(`${"x".repeat(17)} (abcd)`);
    for (const host of [
      "😀".repeat(30),
      "ünïcödé-hôst-ñame-lönger",
      "日本語のホスト名がとても長いマシン",
      `a${"😀".repeat(20)}`,
    ]) {
      const sent = formatKeyHostname(host, "abcd");
      expect(sent.isWellFormed()).toBe(true);
      expect(cloudKeyName(sent).length).toBeLessThanOrEqual(KEY_NAME_MAX);
    }
  });

  test("every host length from 0 to 80 gives a Cloud key name of 1 to 32 code units", () => {
    for (let size = 0; size <= 80; size += 1) {
      const name = cloudKeyName(formatKeyHostname("h".repeat(size)));
      expect(name.length).toBeGreaterThanOrEqual(1);
      expect(name.length).toBeLessThanOrEqual(KEY_NAME_MAX);
    }
  });

  test("the random suffix is 4 lowercase letters or digits", () => {
    for (let i = 0; i < 20; i += 1) expect(randomSuffix()).toMatch(/^[a-z0-9]{4}$/);
  });

  test("names with a suffix (with or without the earlier date) pass through; the plain old name says which key it is", () => {
    expect(displayKeyName("CLI on macbook-air.local (4k7f)", "key_7f2a")).toBe("CLI on macbook-air.local (4k7f)");
    expect(displayKeyName("CLI on macbook-air.local (2026-12-15, 4k7f)", "key_7f2a")).toBe(
      "CLI on macbook-air.local (2026-12-15, 4k7f)",
    );
    expect(displayKeyName("CLI on macbook-air.local", "key_7f2a")).toBe(
      "CLI on macbook-air.local (older key, id ends 7f2a)",
    );
    expect(displayKeyName("My CI key", "key_7f2a")).toBe("My CI key");
    expect(displayKeyName("", "key_7f2a")).toBe("key_7f2a");
    expect(displayKeyName("CLI on testbox", "k1")).toBe("CLI on testbox");
  });
});
