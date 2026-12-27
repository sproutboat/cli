import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import type { CloudIo } from "./cloud";
import { BundleKindUnavailable, buildAndDeploy, hostFor, type BuildPlan } from "./cloud-deploy";
import {
  hiddenObjectsWarning,
  BUNDLE_CODE_MAX_BYTES,
  bundleBlocker,
  chooseUpload,
  withSecretValues,
} from "./bundle-deploy";
import { FAKE_KEY, startFakeCloud, type FakeOptions } from "./cloud-fake";
import type { SproutboatConfig } from "./config";
import { jsonObject } from "./json";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const CODE = "export default { fetch() { return new Response('hi'); } };\n";
const config = (extra: Partial<SproutboatConfig> = {}): SproutboatConfig => ({
  name: "hello",
  main: "src/index.ts",
  compatibility_date: "2026-11-25",
  ...extra,
});

function fakeIo() {
  const lines: string[] = [];
  const io: CloudIo = {
    log: (l) => lines.push(l),
    warn: (l) => lines.push(l),
    interactive: false,
    openUrl: () => true,
    sleep: async () => {},
    choose: async (_q, c) => c[0]!,
  };
  return { io, lines };
}

describe("chooseUpload: one deploy format, the legacy upload only for what a bundle cannot carry", () => {
  test("a plain project goes as a bundle: one esm module and the metadata fromConfig makes, no baked assets", () => {
    const c = chooseUpload({
      config: config({ vars: { MODE: "prod" }, durable_objects: { ROOM: "Room" }, kv_namespaces: ["CACHE"] }),
      code: CODE,
      env: {},
    });
    expect(c.kind).toBe("bundle");
    if (c.kind !== "bundle") return;
    expect(c.upload.mainModule).toBe("index.js");
    expect(c.upload.modules).toEqual([{ name: "index.js", type: "esm", content: CODE }]);
    expect(c.upload.metadata).toMatchObject({ main_module: "index.js", compatibility_date: "2026-11-25" });
    expect(c.upload.metadata.bindings).toEqual(
      expect.arrayContaining([
        { type: "plain_text", name: "MODE", text: "prod" },
        { type: "durable_object_namespace", name: "ROOM", class_name: "Room" },
        { type: "kv_namespace", name: "CACHE" },
      ]),
    );
  });

  test("a date before 2026-11-22 goes the legacy way, which keeps it: the Cloud builds a bundle's older date as 2026-11-22", () => {
    const reads: Partial<SproutboatConfig> = { assets: { directory: "./public", binding: "ASSETS" } };
    for (const extra of [{}, reads, { assets: { directory: "./public" } }, { durable_objects: { ROOM: "Room" } }]) {
      const old = config({ ...extra, compatibility_date: "2026-11-21" });
      expect(bundleBlocker(old, CODE, {})).toMatch(/compatibility_date is before 2026-11-22/);
      expect(chooseUpload({ config: old, code: CODE, env: {} }).kind).toBe("generated");
      const floor = config({ ...extra, compatibility_date: "2026-11-22" });
      expect(chooseUpload({ config: floor, code: CODE, env: {} }).kind).toBe("bundle");
    }
  });

  test("a bundle over the Cloud's 4 MiB of code goes the legacy way, and so does SPROUTBOAT_UPLOAD=generated", () => {
    expect(bundleBlocker(config(), "x".repeat(BUNDLE_CODE_MAX_BYTES + 1), {})).toMatch(/4 MiB/);
    expect(bundleBlocker(config(), "x".repeat(BUNDLE_CODE_MAX_BYTES), {})).toBeUndefined();
    const c = chooseUpload({ config: config(), code: CODE, env: { SPROUTBOAT_UPLOAD: "generated" } });
    expect(c).toEqual({ kind: "generated", why: "SPROUTBOAT_UPLOAD=generated" });
  });

  test("secret values ride as secret_text beside the names the config declares; a name without a value stays a bare name", () => {
    const c = chooseUpload({
      config: config({ secrets: ["API_KEY", "OTHER"] }),
      code: CODE,
      secrets: { API_KEY: "s3cret", EXTRA: "x" },
      env: {},
    });
    if (c.kind !== "bundle") throw new Error("not a bundle");
    const secrets = c.upload.metadata.bindings.filter((b) => b.type === "secret_text");
    expect(secrets).toEqual([
      { type: "secret_text", name: "API_KEY", text: "s3cret" },
      { type: "secret_text", name: "OTHER" },
      { type: "secret_text", name: "EXTRA", text: "x" },
    ]);
    expect(withSecretValues(c.upload.metadata, undefined)).toBe(c.upload.metadata);
  });
});

describe("buildAndDeploy with a bundle (kind: bundle)", () => {
  let work: string;
  beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), "sb-bundle-"));
  });
  afterEach(() => rm(work, { recursive: true, force: true }));

  const bundlePlan = (
    url: string,
    extra: Partial<BuildPlan> = {},
    cfg: SproutboatConfig = config({ secrets: ["API_KEY"] }),
  ): BuildPlan => {
    const c = chooseUpload({ config: cfg, code: CODE, secrets: extra.secrets, env: {} });
    if (c.kind !== "bundle") throw new Error("not a bundle");
    return {
      apiUrl: url,
      token: FAKE_KEY,
      tokenFromEnv: false,
      project: "hello",
      hosts: [hostFor("hello", "acme")],
      bundle: c.upload,
      cli: { version: "9.9.9" },
      noWait: false,
      pollMs: 1,
      retryMs: 1,
      ...extra,
    };
  };
  const withCloud = async (options: FakeOptions, run: (cloud: ReturnType<typeof startFakeCloud>) => Promise<void>) => {
    const cloud = startFakeCloud({ teamKey: true, ...options });
    try {
      await run(cloud);
    } finally {
      cloud.stop();
    }
  };

  test("uploads the module by digest and posts kind bundle with the module list, the metadata and a spec that restates nothing", async () => {
    await withCloud({ applyStates: ["pending", "applied"] }, async (cloud) => {
      const { io, lines } = fakeIo();
      const result = await buildAndDeploy(bundlePlan(cloud.url, { limits: { memory_mb: 64 } }), io);
      expect(result).toMatchObject({ created: true, generation: 1, applied: true });
      expect(lines[0]).toBe(`✓ uploaded         index.js ${sha256(CODE).slice(0, 12)} · 1 KiB`);
      expect(cloud.sources.get(sha256(CODE))).toBeDefined();
      expect(cloud.buildRequests).toHaveLength(1);
      const sent = jsonObject(cloud.buildRequests[0] ?? null) ?? {};
      const bundle = jsonObject(sent.bundle ?? null) ?? {};
      expect(sent.kind).toBe("bundle");
      expect(sent.source_sha256).toBeUndefined();
      expect(bundle.main_module).toBe("index.js");
      expect(bundle.modules).toEqual([{ name: "index.js", type: "esm", sha256: sha256(CODE) }]);
      expect(bundle.metadata).toMatchObject({ main_module: "index.js", compatibility_date: "2026-11-25" });
      // routes and limits are the Cloud's own business and stay in the spec; bindings, crons, consumers and services are derived from the metadata
      expect(sent.spec).toEqual({ hosts_patch: { add: ["hello.acme.sproutboat.app"] }, limits: { memory_mb: 64 } });
    });
  });

  test("secret values go in the build's metadata (the Cloud seals them), not in the spec, and no PATCH follows; --secrets-file works with --no-wait", async () => {
    await withCloud({}, async (cloud) => {
      const { io, lines } = fakeIo();
      await buildAndDeploy(bundlePlan(cloud.url, { secrets: { API_KEY: "s3cret" }, noWait: true }), io);
      const sent = jsonObject(cloud.buildRequests[0] ?? null) ?? {};
      const metadata = jsonObject(jsonObject(sent.bundle ?? null)?.metadata ?? null) ?? {};
      expect(metadata.bindings).toContainEqual({ type: "secret_text", name: "API_KEY", text: "s3cret" });
      expect(JSON.stringify(sent.spec)).not.toContain("s3cret");
      expect(cloud.calls.some((c) => c.method === "PATCH" && c.path.endsWith("/secrets"))).toBe(false);
      expect(lines.join("\n")).not.toContain("s3cret");
    });
  });

  test("a Cloud that answers 'kind must be generated' is BundleKindUnavailable, before anything is accepted", async () => {
    await withCloud({ build: { mode: "bundle-closed" } }, async (cloud) => {
      await expect(buildAndDeploy(bundlePlan(cloud.url), fakeIo().io)).rejects.toBeInstanceOf(BundleKindUnavailable);
      expect(cloud.buildRequests).toHaveLength(0);
    });
  });

  test("a Cloud with no builder that carries the emitter (503 no-bundle-builder) is BundleKindUnavailable too, and other 503s are plain errors", async () => {
    await withCloud({ build: { mode: "no-bundle-builder" } }, async (cloud) => {
      await expect(buildAndDeploy(bundlePlan(cloud.url), fakeIo().io)).rejects.toBeInstanceOf(BundleKindUnavailable);
    });
    await withCloud({ build: { mode: "no-builder" } }, async (cloud) => {
      const error = await buildAndDeploy(bundlePlan(cloud.url), fakeIo().io).then(
        () => null,
        (e) => e,
      );
      expect(error).not.toBeInstanceOf(BundleKindUnavailable);
      expect(String(error)).toContain("no builder is available");
    });
  });

  test("a legacy plan still posts kind generated, and a plan with both or neither is refused", async () => {
    await withCloud({}, async (cloud) => {
      const sourcePath = join(work, "sprout.generated.js");
      await writeFile(sourcePath, CODE);
      await buildAndDeploy({ ...bundlePlan(cloud.url), bundle: undefined, sourcePath }, fakeIo().io);
      expect(jsonObject(cloud.buildRequests[0] ?? null)?.kind).toBe("generated");
      await expect(buildAndDeploy({ ...bundlePlan(cloud.url), sourcePath }, fakeIo().io)).rejects.toThrow(/not both/);
      await expect(buildAndDeploy({ ...bundlePlan(cloud.url), bundle: undefined }, fakeIo().io)).rejects.toThrow(
        /not both/,
      );
    });
  });
});

test("Durable Objects under a date before the id move get a warning, others none", () => {
  const objects = { ROOM: "Room" };
  const old = hiddenObjectsWarning({ compatibility_date: "2026-10-28", durable_objects: objects });
  expect(old).toContain("2026-11-22");
  expect(hiddenObjectsWarning({ compatibility_date: "2026-10-29", durable_objects: objects })).toBeUndefined();
  expect(hiddenObjectsWarning({ compatibility_date: "2026-09-07" })).toBeUndefined();
});
