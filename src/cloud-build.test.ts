import { withoutNotice } from "./test-notice";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { CloudIo } from "./cloud";
import { createCloudOutput, formatSeconds, type CloudOutput } from "./cloud-output";
import {
  buildAndDeploy,
  buildFailureHeadline,
  buildFailureText,
  cancelCloudBuild,
  deployToCloud,
  formatBuildState,
  formatBuildSummary,
  formatLogLines,
  hostFor,
  Interrupted,
  parseBuildView,
  parseSseFrames,
  type BuildPlan,
  waitForCertificate,
} from "./cloud-deploy";
import { jsonObject, type JsonObject } from "./json";
import { FAKE_KEY, startFakeCloud, type FakeOptions } from "./cloud-fake";

const MiB = 1048576;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

type CertCall = Parameters<typeof waitForCertificate>[0];

function fakeIo(
  overrides: Partial<CloudIo> = {},
  options: { verbosity?: "quiet" | "normal" | "verbose"; color?: boolean } = {},
) {
  const lines: string[] = [];
  const log = (l: string) => {
    lines.push(l);
    overrides.log?.(l);
  };
  const warn = (l: string) => {
    lines.push(l);
    overrides.warn?.(l);
  };
  const report: CloudOutput = createCloudOutput(
    { verbosity: options.verbosity ?? "normal", color: options.color ?? false },
    { out: log, err: warn },
  );
  const io: CloudIo = {
    interactive: false,
    openUrl: () => true,
    sleep: async () => {},
    choose: async (_q, choices) => choices[0]!,
    ...overrides,
    log,
    warn,
    report,
  };
  return { io, lines };
}

const view = (extra: JsonObject = {}) =>
  parseBuildView({
    id: "bld_1",
    state: "ready",
    cached: false,
    position: null,
    error: null,
    record_generation: 7,
    stats: { wall_ms: 4100, peak_memory_bytes: 742 * MiB },
    ...extra,
  });

describe("build formatting", () => {
  test("a step's time is seconds with one decimal, under a tenth as <0.1 s", () => {
    expect(formatSeconds(40)).toBe("<0.1 s");
    expect(formatSeconds(400)).toBe("0.4 s");
    expect(formatSeconds(4_100)).toBe("4.1 s");
    expect(formatSeconds(14_580)).toBe("14.6 s");
    expect(formatSeconds(59_400)).toBe("59.4 s");
    expect(formatSeconds(119_600)).toBe("119.6 s");
  });
  test("the summary shows time and peak memory, never the cap", () => {
    expect(formatBuildSummary(view())).toBe("4.1 s · peak memory 742 MB");
  });
  test("a null peak omits the memory part", () => {
    expect(formatBuildSummary(view({ stats: { wall_ms: 900, peak_memory_bytes: null } }))).toBe("0.9 s");
    expect(formatBuildSummary(view({ stats: null }))).toBeUndefined();
  });
  test("a cached build says so", () => {
    expect(formatBuildSummary(view({ cached: true, stats: null }))).toBe("cached · identical to an earlier build");
  });
  test("queue state and log gutter", () => {
    expect(formatBuildState("queued", 1)).toBe("queued, position 1");
    expect(formatBuildState("queued", null)).toBe("queued");
    expect(formatBuildState("queued", 1, "waiting for memory")).toBe("queued, position 1, waiting for memory");
    expect(formatBuildState("building", null)).toBeUndefined();
    expect(formatLogLines("a\nb\n\n")).toEqual(["  | a", "  | b"]);
  });
  test("parseBuildView rejects a reply that is not a build", () => {
    expect(() => parseBuildView({ error: "x" })).toThrow("not a build");
  });
});

describe("parseSseFrames", () => {
  test("splits on blank lines, keeps the tail, drops comments", () => {
    const text =
      ': keepalive\n\nevent: state\ndata: {"state":"queued"}\n\nid: 3\nevent: log\ndata: {"text":"hi\\n"}\n\nevent: do';
    const { frames, rest } = parseSseFrames(text);
    expect(frames).toEqual([
      { event: "state", id: undefined, data: '{"state":"queued"}' },
      { event: "log", id: "3", data: '{"text":"hi\\n"}' },
    ]);
    expect(rest).toBe("event: do");
  });
  test("a frame split across chunks is completed by the next one", () => {
    const first = parseSseFrames("event: log\nid: 1\nda");
    expect(first.frames).toEqual([]);
    const second = parseSseFrames(`${first.rest}ta: {"text":"x"}\n\n`);
    expect(second.frames).toEqual([{ event: "log", id: "1", data: '{"text":"x"}' }]);
    expect(second.rest).toBe("");
  });
  test("accepts CRLF and joins multi-line data", () => {
    const { frames } = parseSseFrames("event: done\r\ndata: a\r\ndata: b\r\n\r\n");
    expect(frames).toEqual([{ event: "done", id: undefined, data: "a\nb" }]);
  });
});

describe("buildAndDeploy", () => {
  let work: string;
  let sourcePath: string;
  const source = "export default { fetch() { return new Response('hi'); } };\n";
  beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), "sb-build-"));
    sourcePath = join(work, "sprout.generated.js");
    await writeFile(sourcePath, source);
  });
  afterEach(() => rm(work, { recursive: true, force: true }));

  const plan = (url: string, extra: Partial<BuildPlan> = {}): BuildPlan => ({
    apiUrl: url,
    token: FAKE_KEY,
    tokenFromEnv: false,
    project: "hello",
    hosts: [hostFor("hello", "acme")],
    sourcePath,
    cli: { version: "9.9.9" },
    noWait: false,
    pollMs: 1,
    retryMs: 1,
    ...extra,
  });
  const withCloud = async (options: FakeOptions, run: (cloud: ReturnType<typeof startFakeCloud>) => Promise<void>) => {
    const cloud = startFakeCloud({ teamKey: true, ...options });
    try {
      await run(cloud);
    } finally {
      cloud.stop();
    }
  };

  test("uploads the source, streams the log, writes the app and waits for the host", async () => {
    await withCloud({ applyStates: ["pending", "applied"] }, async (cloud) => {
      const { io, lines } = fakeIo();
      const result = await buildAndDeploy(plan(cloud.url), io);
      expect(result).toMatchObject({
        created: true,
        generation: 1,
        url: "https://hello.acme.sproutboat.app",
        applied: true,
        buildId: "bld_1",
      });
      expect(lines).toEqual([
        `✓ uploaded         source ${sha256(source).slice(0, 12)} · 1 KiB`,
        "… building         queued, position 1",
        "✓ built            4.1 s · peak memory 742 MB",
      ]);
      expect(cloud.sources.get(sha256(source))).toBeDefined();
      expect(cloud.buildRequests).toEqual([
        {
          source_sha256: sha256(source),
          kind: "generated",
          build: { v: 1, name: "hello", cli: { version: "9.9.9" } },
          spec: { hosts_patch: { add: ["hello.acme.sproutboat.app"] } },
        },
      ]);
      expect(cloud.spec).toMatchObject({ hosts: ["hello.acme.sproutboat.app"] });
      expect(cloud.calls.every((c) => c.auth === `Bearer ${FAKE_KEY}`)).toBe(true);
      expect(cloud.calls.some((c) => c.path.startsWith("/v1/modules/"))).toBe(false);
    });
  });

  test("a first deploy waits for the team certificate before it says the address is ready, with a progress line", async () => {
    await withCloud({ certStates: ["pending", "pending", "ready"] }, async (cloud) => {
      const { io, lines } = fakeIo();
      const result = await buildAndDeploy(plan(cloud.url, { certPollMs: 1 }), io);
      expect(result.applied).toBe(true);
      expect(result.certificate).toMatchObject({ state: "ready", host: "hello.acme.sproutboat.app" });
      expect(lines.filter((l) => l.includes("certificate"))).toHaveLength(2);
      expect(lines.find((l) => l.includes("ordering for *.acme.sproutboat.app"))).toContain("about 3 minutes");
      expect(lines.at(-1)).toContain("ready for *.acme.sproutboat.app");
    });
  });

  test("a certificate still pending at the deadline is reported, not waited on forever", async () => {
    await withCloud({ certStates: ["pending"] }, async (cloud) => {
      const result = await buildAndDeploy(plan(cloud.url, { certWaitMs: 30, certPollMs: 1 }), fakeIo().io);
      expect(result.certificate).toMatchObject({ state: "pending", host: "hello.acme.sproutboat.app" });
      expect(result.certificate!.waitedMs).toBeGreaterThanOrEqual(30);
    });
  });

  test("a failed certificate is reported at once with the reason, without waiting", async () => {
    await withCloud({ certStates: ["failed"] }, async (cloud) => {
      const { io, lines } = fakeIo();
      const result = await buildAndDeploy(plan(cloud.url, { certWaitMs: 60_000, certPollMs: 1 }), io);
      expect(result.certificate).toMatchObject({ state: "failed", error: "dns timeout" });
      expect(lines.some((l) => l.includes("ordering for"))).toBe(false);
    });
  });

  test("a certificate check that errors keeps the deploy a success and says it could not check", async () => {
    const call: CertCall = async () => {
      throw new Error("network down");
    };
    const out = await waitForCertificate(call, { project: "hello" }, "hello.acme.sproutboat.app", fakeIo().io);
    expect(out).toMatchObject({ state: "unchecked", error: "network down" });
  });

  test("Ctrl-C while waiting for the certificate is an interruption, and no sleep outlasts the wait budget", async () => {
    const pending: CertCall = async () => ({
      status: 200,
      text: "",
      headers: new Headers(),
      body: {
        routes: [{ key: "hello.acme.sproutboat.app", kind: "platform", cert: { state: "pending", error: null } }],
      },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      waitForCertificate(pending, { project: "hello" }, "hello.acme.sproutboat.app", fakeIo().io, controller.signal),
    ).rejects.toBeInstanceOf(Interrupted);
    const slept: number[] = [];
    const { io } = fakeIo({ sleep: async (ms) => void slept.push(ms) });
    const out = await waitForCertificate(
      pending,
      { project: "hello", certWaitMs: 20, certPollMs: 60_000 },
      "hello.acme.sproutboat.app",
      io,
    );
    expect(out?.state).toBe("pending");
    expect(Math.max(...slept)).toBeLessThanOrEqual(20);
  });

  test("a Cloud that says nothing about the certificate is not waited on", async () => {
    await withCloud({}, async (cloud) => {
      const result = await buildAndDeploy(plan(cloud.url), fakeIo().io);
      expect(result.certificate).toBeUndefined();
    });
  });

  test("a name with storage left by a deleted app says so before the build log, and a plain deploy does not", async () => {
    await withCloud({ leftoverStorage: true }, async (cloud) => {
      const { io, lines } = fakeIo();
      await buildAndDeploy(plan(cloud.url), io);
      expect(lines).toContain(
        "! This app reattaches the storage left by a deleted app of the same name (KV, D1, R2, queues, Durable Objects). To start empty, deploy under a new name.",
      );
      expect(
        lines.indexOf(
          "! This app reattaches the storage left by a deleted app of the same name (KV, D1, R2, queues, Durable Objects). To start empty, deploy under a new name.",
        ),
      ).toBeLessThan(lines.findIndex((l) => l.includes("✓ built")));
      const again = fakeIo();
      await buildAndDeploy(plan(cloud.url), again.io); // the app exists now: nothing is reattached
      expect(again.lines.join("\n")).not.toContain("reattaches");
    });
    await withCloud({}, async (cloud) => {
      const { io, lines } = fakeIo();
      await buildAndDeploy(plan(cloud.url), io);
      expect(lines.join("\n")).not.toContain("reattaches");
    });
  });

  test("a new app over the app limit stops before the first upload, with the Cloud's own message", async () => {
    const message =
      "Free alpha limit: 5 apps per account, and you have 5. Delete one first. Ask for more at support@sproutboat.com.";
    await withCloud({ appLimitMessage: message }, async (cloud) => {
      await expect(buildAndDeploy(plan(cloud.url), fakeIo().io)).rejects.toThrow(message);
      expect(cloud.sources.size).toBe(0);
      expect(cloud.calls.filter((c) => c.method === "PUT" || c.method === "POST")).toEqual([]);
    });
    // An update of an app that already exists is not a new app: the preflight is not even asked.
    await withCloud({ appLimitMessage: message, appExists: true }, async (cloud) => {
      await buildAndDeploy(plan(cloud.url), fakeIo().io);
      expect(cloud.calls.some((c) => c.path === "/v1/limits")).toBe(false);
    });
    // The Cloud's own refusal at submit (a CLI preflight that could not run) is printed as it is too.
  });

  test("a deploy from source keeps the routes an operator added", async () => {
    const live = ["hello.acme.sproutboat.app", "risulta.dev"];
    await withCloud({ existingHosts: live }, async (cloud) => {
      await buildAndDeploy(plan(cloud.url), fakeIo().io);
      expect(cloud.buildRequests[0]).toMatchObject({ spec: { hosts_patch: { add: ["hello.acme.sproutboat.app"] } } });
      expect(cloud.spec.hosts).toEqual(live);
    });
  });

  test("workers_dev false: the build carries a hosts_patch that removes the platform name and nothing else", async () => {
    const live = ["hello.acme.sproutboat.app", "risulta.dev"];
    await withCloud({ existingHosts: live }, async (cloud) => {
      const result = await buildAndDeploy(
        plan(cloud.url, { hosts: [], unroute: ["hello.acme.sproutboat.app"] }),
        fakeIo().io,
      );
      expect(cloud.buildRequests[0]).toMatchObject({
        spec: { hosts_patch: { remove: ["hello.acme.sproutboat.app"] } },
      });
      expect(cloud.buildRequests[0]!.spec).not.toHaveProperty("hosts_patch.add");
      expect(cloud.spec.hosts).toEqual(["risulta.dev"]);
      expect(result).toMatchObject({ url: undefined, routes: ["risulta.dev"] });
    });
  });

  test("workers_dev false against a Cloud without hosts_patch sends the live routes back without the platform name", async () => {
    const live = ["hello.acme.sproutboat.app", "risulta.dev"];
    await withCloud({ existingHosts: live, legacyHosts: true }, async (cloud) => {
      await buildAndDeploy(plan(cloud.url, { hosts: [], unroute: ["hello.acme.sproutboat.app"] }), fakeIo().io);
      expect(cloud.buildRequests[0]).toMatchObject({ spec: { hosts: ["risulta.dev"] } });
      expect(cloud.spec.hosts).toEqual(["risulta.dev"]);
    });
  });

  test("a Cloud without hosts_patch gets the live routes sent back with the build", async () => {
    await withCloud({ existingHosts: ["risulta.dev"], legacyHosts: true }, async (cloud) => {
      const { io, lines } = fakeIo({}, { verbosity: "verbose" });
      await buildAndDeploy(plan(cloud.url), io);
      expect(cloud.buildRequests).toHaveLength(1);
      expect(cloud.buildRequests[0]).toMatchObject({ spec: { hosts: ["risulta.dev", "hello.acme.sproutboat.app"] } });
      expect(cloud.spec.hosts).toEqual(["risulta.dev", "hello.acme.sproutboat.app"]);
      expect(lines.some((line) => line.includes("no hosts_patch yet"))).toBe(true);
    });
  });

  test("an unchanged source is not uploaded again", async () => {
    await withCloud({}, async (cloud) => {
      cloud.sources.set(sha256(source), new TextEncoder().encode(source));
      const { io, lines } = fakeIo();
      await buildAndDeploy(plan(cloud.url, { noWait: true }), io);
      expect(lines[0]).toBe(`- uploaded         source ${sha256(source).slice(0, 12)} · 1 KiB · unchanged`);
      expect(cloud.calls.filter((c) => c.method === "PUT" && c.path.startsWith("/v1/sources/"))).toEqual([]);
    });
  });

  test("a cache hit needs no stream", async () => {
    await withCloud({ build: { mode: "cached" } }, async (cloud) => {
      const { io, lines } = fakeIo();
      const result = await buildAndDeploy(plan(cloud.url), io);
      expect(result).toMatchObject({ generation: 1, applied: true });
      expect(lines).toContain("✓ built            cached · identical to an earlier build");
      expect(cloud.eventRequests).toEqual([]);
    });
  });

  test("a failed build is an error carrying the sanitised message", async () => {
    await withCloud({ build: { mode: "failed" } }, async (cloud) => {
      const { io, lines } = fakeIo();
      await expect(buildAndDeploy(plan(cloud.url), io)).rejects.toThrow(
        "build failed: porffor: unsupported syntax at index.js:3",
      );
      expect(lines.some((l) => l.startsWith("  | "))).toBe(false);
      expect(cloud.spec).toEqual({});
    });
  });

  test("the memory-cap message is shown verbatim", async () => {
    await withCloud({ build: { mode: "memory-cap" } }, async (cloud) => {
      await expect(buildAndDeploy(plan(cloud.url), fakeIo().io)).rejects.toThrow("porffor stopped: ran out of memory");
    });
  });

  test("a queued build held back for memory shows why, once, and keeps waiting", async () => {
    const waiting = "waiting for memory (1172 MB available, a build needs 1600 MB)";
    await withCloud({ build: { waiting } }, async (cloud) => {
      const { io, lines } = fakeIo();
      const result = await buildAndDeploy(plan(cloud.url), io);
      expect(result.applied).toBe(true);
      const building = lines.filter((l) => l.includes("building"));
      expect(building).toEqual([`… building         queued, position 1, ${waiting}`]);
    });
  });

  test("a failed build prints its peak memory", async () => {
    await withCloud({ build: { mode: "memory-cap" } }, async (cloud) => {
      const { io, lines } = fakeIo();
      await expect(buildAndDeploy(plan(cloud.url), io)).rejects.toThrow("ran out of memory");
      expect(lines.at(-1)).toBe("✗ built            peak memory 1200 MB");
    });
  });

  test("builds-disabled and no-builder say the Cloud cannot build", async () => {
    await withCloud({ build: { mode: "disabled" } }, async (cloud) => {
      await expect(buildAndDeploy(plan(cloud.url), fakeIo().io)).rejects.toThrow(
        "this Cloud cannot build right now: builds are not enabled on it",
      );
    });
    await withCloud({ build: { mode: "no-builder" } }, async (cloud) => {
      await expect(buildAndDeploy(plan(cloud.url), fakeIo().io)).rejects.toThrow("no builder is available");
    });
  });

  test("a 429 shows the Cloud's message", async () => {
    await withCloud({ build: { mode: "queue-full" } }, async (cloud) => {
      await expect(buildAndDeploy(plan(cloud.url), fakeIo().io)).rejects.toThrow(
        "at most 2 builds at once per team; wait for one to finish",
      );
    });
  });

  test("--no-wait returns once the build is accepted", async () => {
    await withCloud({}, async (cloud) => {
      const { io, lines } = fakeIo();
      const result = await buildAndDeploy(plan(cloud.url, { noWait: true }), io);
      expect(result).toMatchObject({ generation: undefined, applied: "skipped", buildId: "bld_1" });
      expect(lines.at(-1)).toBe("… building         queued, position 1");
      expect(cloud.eventRequests).toEqual([]);
      expect(cloud.spec).toEqual({});
    });
  });

  test("an interrupt cancels the build and throws Interrupted", async () => {
    await withCloud({ build: { mode: "hang" } }, async (cloud) => {
      const controller = new AbortController();
      const { io } = fakeIo({ log: (line) => line.includes("building") && controller.abort() });
      await expect(buildAndDeploy(plan(cloud.url), io, controller.signal)).rejects.toBeInstanceOf(Interrupted);
      expect(cloud.cancels).toEqual(["bld_1"]);
    });
  });

  test("cancelCloudBuild sends DELETE and returns the view", async () => {
    await withCloud({ build: { mode: "hang" } }, async (cloud) => {
      await buildAndDeploy(plan(cloud.url, { noWait: true }), fakeIo().io);
      const canceled = await cancelCloudBuild(plan(cloud.url), "bld_1");
      expect(canceled.state).toBe("canceled");
      expect(cloud.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/builds/bld_1" });
    });
  });

  test("a dropped connection resumes from the last log line without repeating it", async () => {
    await withCloud({ build: { dropAfterLogs: 1 } }, async (cloud) => {
      const { io, lines } = fakeIo({}, { verbosity: "verbose" });
      const result = await buildAndDeploy(plan(cloud.url), io);
      expect(result.applied).toBe(true);
      expect(cloud.eventRequests).toEqual(["?after=0", "?after=1"]);
      expect(lines.filter((l) => l.startsWith("  | "))).toEqual([
        "  | porffor: compiled in 1.0 s",
        "  | Compiled in 4.1 s",
      ]);
    });
  });

  test("a Cloud that sends steps gets a heading when the log moves to a step and the times at the end in --verbose; the default hides them", async () => {
    await withCloud({ build: { steps: true, logs: ["$ astro build\n", "built in 4.1 s\n"] } }, async (cloud) => {
      const { io, lines } = fakeIo({}, { verbosity: "verbose" });
      await buildAndDeploy(plan(cloud.url), io);
      const plain = lines.map((l) => stripVTControlCharacters(l));
      expect(plain).toContain("▸ Building application");
      expect(plain).toContain("  | $ astro build");
      expect(plain).toContain("▸ Compiling");
      expect(plain).toContain("  | built in 4.1 s");
      expect(plain).toContain("✓ Initializing build environment  9.0 s");
      expect(plain).toContain("✓ Building application  12.9 s");
      expect(plain).toContain("✓ Compiling  4.1 s");
      expect(plain).toContain("✓ Deploying  0.8 s");
    });
    await withCloud({}, async (cloud) => {
      const { io, lines } = fakeIo();
      await buildAndDeploy(plan(cloud.url), io);
      expect(lines.some((l) => l.includes("▸"))).toBe(false);
      expect(lines.some((l) => l.includes("  | "))).toBe(false);
    });
  });

  test("with no event stream it falls back to polling the build", async () => {
    await withCloud({ build: { noEvents: true } }, async (cloud) => {
      const result = await buildAndDeploy(plan(cloud.url), fakeIo().io);
      expect(result).toMatchObject({ generation: 1, applied: true });
      expect(cloud.calls.filter((c) => c.method === "GET" && c.path === "/v1/builds/bld_1").length).toBeGreaterThan(1);
    });
  });

  test("assets are pushed before the build names them, and the current ref is kept without assets", async () => {
    const site = join(work, "site");
    await mkdir(site);
    await writeFile(join(site, "index.html"), "<h1>hi</h1>");
    const { buildAssetBundle } = await import("./cloud-deploy");
    const bundle = buildAssetBundle(work, { directory: "site" });
    await withCloud({}, async (cloud) => {
      await buildAndDeploy(plan(cloud.url, { assets: bundle, noWait: true }), fakeIo().io);
      const order = cloud.calls.map((c) => c.path.replace(/[0-9a-f]{64}/, "<sha>"));
      expect(order.indexOf("/v1/assets/manifests/<sha>")).toBeLessThan(order.indexOf("/v1/apps/hello/builds"));
      expect(cloud.buildRequests[0]).toMatchObject({ spec: { assets_manifest_ref: `assets/${bundle.manifestSha}` } });
    });
    const ref = `assets/${"a".repeat(64)}`;
    await withCloud({ appExists: true, existingAssetsRef: ref }, async (cloud) => {
      await buildAndDeploy(plan(cloud.url, { noWait: true }), fakeIo().io);
      expect(cloud.buildRequests[0]).toMatchObject({ spec: { assets_manifest_ref: ref } });
    });
  });

  test("a source over 8 MiB or not UTF-8 is refused before any upload", async () => {
    await withCloud({}, async (cloud) => {
      await writeFile(sourcePath, new Uint8Array(8 * MiB + 1).fill(97));
      await expect(buildAndDeploy(plan(cloud.url), fakeIo().io)).rejects.toThrow("at most 8 MiB");
      await writeFile(sourcePath, new Uint8Array([0xff, 0xfe, 0x41]));
      await expect(buildAndDeploy(plan(cloud.url), fakeIo().io)).rejects.toThrow("not valid UTF-8");
      expect(cloud.calls).toEqual([]);
    });
  });

  test("--module against a team key says modules are built by the Cloud", async () => {
    await withCloud({}, async (cloud) => {
      const module = join(work, "app.so");
      await writeFile(module, "module-bytes");
      await expect(
        deployToCloud(
          {
            apiUrl: cloud.url,
            token: FAKE_KEY,
            tokenFromEnv: false,
            project: "hello",
            hosts: ["hello.acme.sproutboat.app"],
            modulePath: module,
            noWait: false,
          },
          fakeIo().io,
        ),
      ).rejects.toThrow("modules are built by the Cloud; run `sproutboat deploy` without --module");
    });
  });
});

describe("the CLI end to end, building from source", () => {
  const main = join(import.meta.dir, "main.ts");
  let config: string;
  let project: string;
  const run = async (args: string[], env: Record<string, string>) => {
    const child = Bun.spawn([process.execPath, main, ...args], {
      env: {
        ...process.env,
        SPROUTBOAT_CONFIG_DIR: config,
        SPROUTBOAT_NO_UPDATE_CHECK: "1",
        SPROUTBOAT_API_TOKEN: "",
        SPROUTBOAT_TOKEN: "",
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };
  beforeEach(async () => {
    config = await mkdtemp(join(tmpdir(), "sb-cfg-"));
    project = await mkdtemp(join(tmpdir(), "sb-proj-"));
    await mkdir(join(project, "src"));
    await writeFile(join(project, "src", "index.js"), "export default { fetch() { return new Response('hi'); } };\n");
    await dated("2026-11-22");
    await writeFile(join(project, "app.so"), "module-bytes");
  });
  const dated = (date: string) =>
    writeFile(
      join(project, "sproutboat.jsonc"),
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "${date}", "account": "acme" }`,
    );
  afterEach(async () => {
    await rm(config, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  test("a date before 2026-11-22 is uploaded as generated source, which keeps the date, with no bundle request first", async () => {
    await dated("2026-09-07");
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const out = await run(["deploy", project, "--verbose"], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
      });
      expect(out.code, out.stderr).toBe(0);
      expect(cloud.buildRequests.map((r) => jsonObject(r)?.kind)).toEqual(["generated"]);
      expect(out.stdout).toContain("the legacy upload: compatibility_date is before 2026-11-22");
      const source = [...cloud.sources.values()].map((bytes) => new TextDecoder().decode(bytes)).join("");
      expect(source).toContain('__sbCompat = "2026-09-07"');
    } finally {
      cloud.stop();
    }
  });

  test("an older date with a named Durable Object warns before the deploy", async () => {
    const config = (date: string) =>
      writeFile(
        join(project, "sproutboat.jsonc"),
        `{ "name": "hello", "main": "src/index.js", "compatibility_date": "${date}", "account": "acme",
          "durable_objects": { "COUNTER": "Counter" } }`,
      );
    await writeFile(
      join(project, "src", "index.js"),
      "export class Counter { fetch() { return new Response('1'); } }\nexport default { fetch() { return new Response('hi'); } };\n",
    );
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const env = { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY };
      await config("2026-10-28");
      const old = await run(["deploy", project, "--dry-run"], env);
      expect(old.code, old.stderr).toBe(0);
      expect(old.stdout + old.stderr).toContain("its named objects look empty under this date");
      await config("2026-10-29");
      const later = await run(["deploy", project, "--dry-run"], env);
      expect(later.code, later.stderr).toBe(0);
      expect(later.stdout + later.stderr).not.toContain("named objects look empty");
    } finally {
      cloud.stop();
    }
  });

  test("deploy with no --module bundles, uploads the bundle and its metadata, builds in the Cloud and prints the result", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const out = await run(["deploy", project], { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY });
      expect(withoutNotice(out.stderr)).toBe("");
      expect(out.code).toBe(0);
      expect(out.stdout).toContain("hello → acme");
      expect(out.stdout).toMatch(/✓ bundled +src\/index\.js · \d+ KiB/);
      expect(out.stdout).toMatch(/✓ uploaded +index\.js [0-9a-f]{12} · \d+ KiB/);
      expect(jsonObject(cloud.buildRequests[0] ?? null)?.kind).toBe("bundle");
      expect(out.stdout).toContain("… building         queued, position 1");
      expect(out.stdout).not.toContain("  | porffor: compiled in 1.0 s");
      expect(out.stdout).toContain("✓ built            4.1 s · peak memory 742 MB");
      expect(out.stdout).toContain("✓ live             https://hello.acme.sproutboat.app · generation 1");
      expect(cloud.modules.size).toBe(0);
    } finally {
      cloud.stop();
    }
  });

  test("a Cloud that does not take the bundle kind gets the legacy upload, with one warning and nothing accepted twice", async () => {
    for (const mode of ["bundle-closed", "no-bundle-builder"] as const) {
      const cloud = startFakeCloud({ teamKey: true, build: { mode } });
      try {
        const out = await run(["deploy", project], { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY });
        expect(out.code, out.stderr).toBe(0);
        expect(out.stderr).toContain("this Cloud does not take a bundle upload");
        expect(out.stderr).toContain("uploading the legacy generated source instead");
        expect(cloud.buildRequests.map((r) => jsonObject(r)?.kind)).toEqual(["generated"]);
      } finally {
        cloud.stop();
      }
    }
  });

  test("SPROUTBOAT_UPLOAD=generated sends the legacy upload (the escape hatch), and says why in the plan", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const out = await run(["deploy", project, "--verbose"], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
        SPROUTBOAT_UPLOAD: "generated",
      });
      expect(out.code, out.stderr).toBe(0);
      expect(out.stdout).toContain("the legacy upload: SPROUTBOAT_UPLOAD=generated");
      expect(out.stdout).toMatch(/✓ uploaded +source [0-9a-f]{12} · \d+ KiB/);
      expect(jsonObject(cloud.buildRequests[0] ?? null)?.kind).toBe("generated");
    } finally {
      cloud.stop();
    }
  });

  test("a failed build exits 1 with the message", async () => {
    const cloud = startFakeCloud({ teamKey: true, build: { mode: "memory-cap" } });
    try {
      const out = await run(["deploy", project], { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY });
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("porffor stopped: ran out of memory");
    } finally {
      cloud.stop();
    }
  });

  test("--no-wait prints the build id and its status path", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const out = await run(["deploy", project, "--no-wait"], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
      });
      expect(out.code).toBe(0);
      expect(out.stdout).toContain(`✓ queued           ${cloud.url}/v1/builds/bld_1`);
      expect(out.stdout).not.toContain("Build queued for hello");
    } finally {
      cloud.stop();
    }
  });

  test("--dry-run prints the plan and uploads nothing", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const out = await run(["deploy", project, "--dry-run"], { SPROUTBOAT_API_URL: cloud.url });
      expect(out.code).toBe(0);
      expect(out.stdout).toContain("hello → acme");
      expect(out.stdout).toContain("route     https://hello.acme.sproutboat.app");
      expect(out.stdout).toContain("build     in the Cloud: your bundle and its metadata go up as they are");
      expect(out.stdout).toContain("✓ dry run          nothing built or uploaded");
      expect(out.stdout).not.toContain("team      acme");
      expect(cloud.calls.filter((c) => c.method !== "GET")).toEqual([]);
    } finally {
      cloud.stop();
    }
  });

  test("--module with a team key explains that modules are built by the Cloud", async () => {
    const cloud = startFakeCloud({ teamKey: true });
    try {
      const out = await run(["deploy", project, "--module", join(project, "app.so")], {
        SPROUTBOAT_API_URL: cloud.url,
        SPROUTBOAT_API_TOKEN: FAKE_KEY,
      });
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("modules are built by the Cloud; run `sproutboat deploy` without --module");
    } finally {
      cloud.stop();
    }
  });
});

describe("failure headline and host note", () => {
  test("progress lines never headline a failure", () => {
    expect(buildFailureHeadline("hello.js parsed\nhello.js generated IR\nthe compile did not finish")).toBe(
      "the compile did not finish",
    );
  });
  test("the compiler's reason wins over progress lines", () => {
    expect(buildFailureHeadline("parsed\ngenerated IR\nError: unsupported syntax at index.js:3")).toBe(
      "Error: unsupported syntax at index.js:3",
    );
    expect(buildFailureHeadline("[12ms] parsed\nthe compile timed out after 55 s")).toBe(
      "the compile timed out after 55 s",
    );
  });
  test("abi_rejected is shown in full, a sentence to a line; other failures keep the headline", () => {
    const message =
      "the app's code does not fit the runtime generation (abi_rejected): it changes the shared units (commonUnits). shared units that differ: node_internal_encoding. likely cause: the app reads encodeInto().written. This is not a CLI version mismatch: the runtime is the Cloud's. a.js parsed";
    expect(buildFailureText({ code: "abi_rejected", message })).toBe(
      "the app's code does not fit the runtime generation (abi_rejected): it changes the shared units (commonUnits)\n  shared units that differ: node_internal_encoding\n  likely cause: the app reads encodeInto().written\n  This is not a CLI version mismatch: the runtime is the Cloud's",
    );
    expect(buildFailureText({ code: "compile_failed", message: "parsed\nError: unsupported syntax" })).toBe(
      "Error: unsupported syntax",
    );
    expect(buildFailureText(null)).toBe("no reason given");
  });
  test("an empty message has a placeholder", () => {
    expect(buildFailureHeadline(undefined)).toBe("no reason given");
  });
});
