import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { bunHost, KIT_BUN_SHA256, kitBunVersion, RELEASE_KIT_BUN, resolveKitBun, unzipEntry } from "./kit-bun";

const root = mkdtempSync(join(tmpdir(), "kit-bun-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A zip with one file, stored (method 0) or deflated (method 8), laid out as Bun's release zips are. */
function zipOf(name: string, data: Uint8Array, method: 0 | 8): Uint8Array<ArrayBuffer> {
  const body = method === 8 ? new Uint8Array(deflateRawSync(data)) : data;
  const nameBytes = new TextEncoder().encode(name);
  const local = new Uint8Array(30 + nameBytes.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(8, method, true);
  lv.setUint32(18, body.length, true);
  lv.setUint32(22, data.length, true);
  lv.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  const central = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(10, method, true);
  cv.setUint32(20, body.length, true);
  cv.setUint32(24, data.length, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint32(42, 0, true);
  central.set(nameBytes, 46);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, local.length + body.length, true);
  const out = new Uint8Array(local.length + body.length + central.length + end.length);
  out.set(local, 0);
  out.set(body, local.length);
  out.set(central, local.length + body.length);
  out.set(end, local.length + body.length + central.length);
  return out;
}

const fakeBun = (version: string) => new TextEncoder().encode(`#!/bin/sh\necho ${version}\n`);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("which Bun runs the kit", () => {
  test("a release kit has no recorded Bun and runs on 1.4.5; a kit that records one runs on that", () => {
    const old = join(root, "kit-old");
    mkdirSync(old, { recursive: true });
    expect(kitBunVersion(old)).toBe(RELEASE_KIT_BUN);
    expect(RELEASE_KIT_BUN).toBe("1.4.5");
    const recorded = join(root, "kit-new");
    mkdirSync(join(recorded, "generation"), { recursive: true });
    writeFileSync(join(recorded, "generation", "manifest.json"), JSON.stringify({ abi: "x", bunVersion: "1.5.0" }));
    expect(kitBunVersion(recorded)).toBe("1.5.0");
    writeFileSync(join(recorded, "generation", "manifest.json"), "not json");
    expect(kitBunVersion(recorded)).toBe("1.4.5");
  });

  test("the pins cover the four hosts Bun ships and match the sproutd installer on Linux", () => {
    expect([...KIT_BUN_SHA256.keys()].sort()).toEqual([
      "1.4.5/darwin-aarch64",
      "1.4.5/darwin-x64",
      "1.4.5/linux-aarch64",
      "1.4.5/linux-x64",
    ]);
    expect(KIT_BUN_SHA256.get("1.4.5/linux-x64")).toBe(
      "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb",
    );
    expect(KIT_BUN_SHA256.get("1.4.5/linux-aarch64")).toBe(
      "18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84",
    );
    expect(bunHost("darwin", "arm64")).toBe("darwin-aarch64");
    expect(bunHost("linux", "x64")).toBe("linux-x64");
    expect(bunHost("win32", "x64")).toBeUndefined();
  });

  const versions = new Map([
    ["/env/bun", "1.5.0"],
    ["/path/bun", "1.4.5"],
    ["/path/bun-new", "1.5.0"],
  ]);
  const versionOf = (path: string) => versions.get(path);
  const base = { cacheRoot: join(root, "unused"), versionOf, host: "linux-x64" };

  test("SPROUTBOAT_KIT_BUN is used as given; otherwise a bun on PATH only of exactly that version", async () => {
    expect(
      await resolveKitBun("1.4.5", {
        ...base,
        env: { SPROUTBOAT_KIT_BUN: "/env/bun" },
        which: () => "/path/bun",
        runtime: undefined,
      }),
    ).toEqual({
      path: "/env/bun",
      version: "1.5.0",
      source: "env",
    });
    expect(await resolveKitBun("1.4.5", { ...base, env: {}, which: () => "/path/bun", runtime: undefined })).toEqual({
      path: "/path/bun",
      version: "1.4.5",
      source: "path",
    });
    await expect(
      resolveKitBun("1.4.5", {
        ...base,
        env: { SPROUTBOAT_KIT_BUN: "/nowhere" },
        which: () => null,
        runtime: undefined,
      }),
    ).rejects.toThrow("SPROUTBOAT_KIT_BUN=/nowhere is not a Bun that runs here");
  });

  test("a bun 1.5.0 on PATH is passed over for the CLI's own Bun when that one is the generation's", async () => {
    const chosen = await resolveKitBun("1.4.5", {
      ...base,
      env: {},
      which: () => "/path/bun-new",
      runtime: { path: "/cli/bun", version: "1.4.5" },
    });
    expect(chosen).toEqual({ path: "/cli/bun", version: "1.4.5", source: "runtime" });
  });

  test("with no matching Bun at all (no system bun, a compiled CLI on Bun 1.5.0) the pinned Bun is downloaded once, then cached", async () => {
    const zip = zipOf("bun-linux-x64/bun", fakeBun("1.4.5"), 8);
    const cacheRoot = join(root, "cache-download");
    {
      let downloads = 0;
      const urls: string[] = [];
      const options = {
        cacheRoot,
        env: {},
        which: () => null,
        runtime: undefined,
        host: "linux-x64",
        pins: new Map([["1.4.5/linux-x64", sha(zip)]]),
        fetcher: async (url: string) => {
          urls.push(url);
          return new Response(zip);
        },
        onDownload: () => (downloads += 1),
      };
      const first = await resolveKitBun("1.4.5", options);
      expect(first).toEqual({
        path: join(cacheRoot, "bun-1.4.5-linux-x64", "bun"),
        version: "1.4.5",
        source: "download",
      });
      expect(urls).toEqual(["https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip"]);
      const second = await resolveKitBun("1.4.5", options);
      expect(second.source).toBe("cache");
      expect(downloads).toBe(1);
    }
  });

  test("a download that does not match the pin is refused and nothing is cached", async () => {
    const cacheRoot = join(root, "cache-bad");
    await expect(
      resolveKitBun("1.4.5", {
        cacheRoot,
        env: {},
        which: () => null,
        runtime: undefined,
        host: "linux-x64",
        fetcher: async () => new Response(zipOf("bun-linux-x64/bun", fakeBun("1.4.5"), 0)),
      }),
    ).rejects.toThrow("does not match its pinned sha256");
    expect(existsSync(join(cacheRoot, "bun-1.4.5-linux-x64"))).toBe(false);
  });

  test("a Bun this CLI has no pin for says how to supply it", async () => {
    await expect(
      resolveKitBun("1.9.9", {
        cacheRoot: join(root, "cache-none"),
        env: {},
        which: () => null,
        runtime: undefined,
        host: "linux-x64",
      }),
    ).rejects.toThrow(
      "the kit needs Bun 1.9.9, which this CLI cannot download for linux-x64: put it on PATH, or set SPROUTBOAT_KIT_BUN to it",
    );
  });

  test("the zip reader takes stored and deflated entries", () => {
    const data = new TextEncoder().encode("hello bun ".repeat(50));
    expect(new TextDecoder().decode(unzipEntry(zipOf("a/b", data, 0), "a/b"))).toBe("hello bun ".repeat(50));
    expect(new TextDecoder().decode(unzipEntry(zipOf("a/b", data, 8), "a/b"))).toBe("hello bun ".repeat(50));
    expect(() => unzipEntry(zipOf("a/b", data, 8), "a/c")).toThrow("the archive has no a/c");
    expect(() => unzipEntry(new Uint8Array(30), "a")).toThrow("not a zip archive");
  });
});
