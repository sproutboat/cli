import { expect, test } from "bun:test";
import { isServed, versionUrl, waitForNpm } from "./wait-for-npm";

/** A registry that serves each version after the given number of lookups of it (0 = already there). */
function registry(after: Record<string, number>) {
  const lookups: Record<string, number> = {};
  const fetchFn = async (url: string) => {
    const spec = Object.keys(after).find((s) => url === versionUrl(s));
    if (!spec) return { status: 404 };
    lookups[spec] = (lookups[spec] ?? 0) + 1;
    return { status: (lookups[spec] ?? 0) > (after[spec] ?? 0) ? 200 : 404 };
  };
  return { fetchFn, lookups };
}

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

test("the registry URL of a scoped and an unscoped package", () => {
  expect(versionUrl("@sproutboat/cli-linux-x64@0.76.0")).toBe(
    "https://registry.npmjs.org/@sproutboat/cli-linux-x64/0.76.0",
  );
  expect(versionUrl("sproutboat@0.76.0")).toBe("https://registry.npmjs.org/sproutboat/0.76.0");
  expect(() => versionUrl("sproutboat")).toThrow("name@version");
  expect(() => versionUrl("@scope/name")).toThrow("name@version");
});

test("a network error is not-yet, not a crash", async () => {
  expect(
    await isServed("a@1.0.0", async () => {
      throw new Error("ECONNRESET");
    }),
  ).toBe(false);
});

test("returns once every version is served, after waiting for the late one", async () => {
  const { fetchFn, lookups } = registry({ "a@1.0.0": 0, "b@1.0.0": 3 });
  const c = clock();
  const lines: string[] = [];
  const served = await waitForNpm({
    specs: ["a@1.0.0", "b@1.0.0"],
    fetch: fetchFn,
    ...c,
    intervalMs: 30_000,
    timeoutMs: 20 * 60_000,
    log: (l) => lines.push(l),
  });
  expect(served.sort()).toEqual(["a@1.0.0", "b@1.0.0"]);
  expect(lookups["a@1.0.0"]).toBe(1); // not asked again once served
  expect(lookups["b@1.0.0"]).toBe(4);
  expect(c.now()).toBe(90_000);
  expect(lines.some((l) => l.startsWith("waiting  b@1.0.0"))).toBe(true);
});

test("times out naming the missing versions", async () => {
  const { fetchFn } = registry({ "a@1.0.0": 0, "b@1.0.0": 1_000_000 });
  await expect(
    waitForNpm({
      specs: ["a@1.0.0", "b@1.0.0"],
      fetch: fetchFn,
      ...clock(),
      intervalMs: 60_000,
      timeoutMs: 10 * 60_000,
      log: () => {},
    }),
  ).rejects.toThrow(/does not serve b@1\.0\.0 after/);
});

test("--once looks a single time and reports instead of failing", async () => {
  const { fetchFn, lookups } = registry({ "a@1.0.0": 0, "b@1.0.0": 1_000_000 });
  const lines: string[] = [];
  const served = await waitForNpm({
    specs: ["a@1.0.0", "b@1.0.0"],
    fetch: fetchFn,
    once: true,
    log: (l) => lines.push(l),
  });
  expect(served).toEqual(["a@1.0.0"]);
  expect(lookups["b@1.0.0"]).toBe(1);
  expect(lines).toContain("missing  b@1.0.0");
});
