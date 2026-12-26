import { expect, test } from "bun:test";
import { distTagsUrl, isServed, versionUrl, waitForNpm } from "./wait-for-npm";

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

function withTags(tags: Record<string, Record<string, string>>) {
  return async (url: string) => {
    const dist = /\/-\/package\/(.+)\/dist-tags$/.exec(url);
    if (dist) {
      const name = decodeURIComponent(dist[1] ?? "");
      const found = tags[name];
      return found ? { status: 200, json: async () => found } : { status: 404 };
    }
    return { status: 200 };
  };
}

test("--not-latest passes while latest is another version, and names a package whose latest is the candidate", async () => {
  const log = () => {};
  const ok = withTags({ "@x/a": { latest: "1.0.0", next: "1.1.0-rc.1" }, b: { latest: "2.0.0" } });
  await waitForNpm({ specs: ["@x/a@1.1.0-rc.1", "b@2.1.0-rc.1"], fetch: ok, once: true, notLatest: true, log });
  const bad = withTags({ "@x/a": { latest: "1.1.0-rc.1" } });
  await expect(
    waitForNpm({ specs: ["@x/a@1.1.0-rc.1"], fetch: bad, once: true, notLatest: true, log }),
  ).rejects.toThrow("@x/a@1.1.0-rc.1 as latest");
});

test("--not-latest leaves an unchanged plain version alone: it is latest since its own release", async () => {
  const log = () => {};
  const tags = withTags({ "@x/dev": { latest: "0.2.0" }, b: { latest: "2.0.0" } });
  await waitForNpm({ specs: ["b@2.1.0-rc.1", "@x/dev@0.2.0"], fetch: tags, once: true, notLatest: true, log });
});

test("--not-latest: a package npm does not know has no latest; an unreadable answer is an error", async () => {
  const log = () => {};
  await waitForNpm({ specs: ["new@1.0.0-rc.1"], fetch: withTags({}), once: true, notLatest: true, log });
  const broken = async (url: string) => (url.includes("dist-tags") ? { status: 500 } : { status: 200 });
  await expect(
    waitForNpm({ specs: ["a@1.0.0-rc.1"], fetch: broken, once: true, notLatest: true, log }),
  ).rejects.toThrow("could not read the dist-tags");
});

test("the lookups work for a candidate version and for a scoped name", () => {
  expect(versionUrl("@sproutboat/dev@0.1.9-rc.1")).toBe("https://registry.npmjs.org/@sproutboat/dev/0.1.9-rc.1");
  expect(distTagsUrl("@sproutboat/dev@0.1.9-rc.1")).toBe(
    "https://registry.npmjs.org/-/package/@sproutboat%2fdev/dist-tags",
  );
  expect(distTagsUrl("sproutboat@0.79.0-rc.1")).toBe("https://registry.npmjs.org/-/package/sproutboat/dist-tags");
});
