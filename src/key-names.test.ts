import { describe, expect, test } from "bun:test";
import { displayKeyName, formatKeyHostname, localDate, randomSuffix } from "./key-names";

describe("unique key names", () => {
  test("format: hostname (YYYY-MM-DD, 4 chars), with the local date", () => {
    expect(localDate(new Date(2026, 11, 15, 23, 59, 59))).toBe("2026-12-15");
    expect(localDate(new Date(2026, 0, 2, 0, 0, 1))).toBe("2026-01-02");
    expect(formatKeyHostname("macbook-air.local", new Date(2026, 11, 15, 12, 0), "4k7f")).toBe(
      "macbook-air.local (2026-12-15, 4k7f)",
    );
  });

  test("the host is cut at 38 characters and an empty host becomes cli", () => {
    const long = "a".repeat(60);
    const name = formatKeyHostname(long, new Date(2026, 11, 15), "abcd");
    expect(name).toBe(`${"a".repeat(38)} (2026-12-15, abcd)`);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(formatKeyHostname("", new Date(2026, 11, 15), "abcd")).toBe("cli (2026-12-15, abcd)");
  });

  test("the random suffix is 4 lowercase letters or digits", () => {
    for (let i = 0; i < 20; i += 1) expect(randomSuffix()).toMatch(/^[a-z0-9]{4}$/);
  });

  test("old CLI keys say which key they are by the end of the id; new names pass through", () => {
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
