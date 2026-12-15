import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_KEY, startFakeCloud, type FakeOptions } from "./cloud-fake";
import { explainApiFailure } from "./cloud";
import { jsonObject } from "./json";
import { missingRequiredSecrets, requiredSecretsMessage } from "./required-secrets";

describe("the rule and its words", () => {
  test("a name is missing unless the app holds it or this deploy sets it", () => {
    expect(missingRequiredSecrets(["A", "B", "C"], ["A"], ["C"])).toEqual(["B"]);
    expect(missingRequiredSecrets([], [], [])).toEqual([]);
    expect(missingRequiredSecrets(["A"], [], [])).toEqual(["A"]);
  });

  test("Wrangler's wording: the names, then the two ways out; a first deploy has only the file", () => {
    expect(requiredSecretsMessage(["API_KEY", "DB_URL"])).toBe(
      "The following required secrets have not been set: API_KEY, DB_URL\n" +
        "Use `sproutboat secrets put <NAME>` to set secrets before deploying,\n" +
        "or supply them when deploying with `sproutboat deploy --secrets-file <path-to-file>`.",
    );
    const first = requiredSecretsMessage(["API_KEY"], true);
    expect(first).toStartWith("The following required secrets have not been set: API_KEY\n");
    expect(first).toContain(
      "This app does not exist yet, so secrets cannot be set in advance with `sproutboat secrets put`.",
    );
    expect(first).toContain("sproutboat deploy --secrets-file <path-to-file>");
    expect(first).not.toContain("Use `sproutboat secrets put <NAME>`");
  });

  test("the Cloud's 409s are shown in the CLI's words, never as a bare HTTP status", () => {
    const missing = JSON.stringify({ error: "x", reason: "required-secrets-missing", names: ["API_KEY"] });
    expect(explainApiFailure(409, missing, false)).toBe(requiredSecretsMessage(["API_KEY"]));
    const delet = JSON.stringify({
      error: "API_KEY is listed under secrets.required by the live version",
      reason: "secret-required",
      names: ["API_KEY"],
    });
    expect(explainApiFailure(409, delet, false)).toBe("API_KEY is listed under secrets.required by the live version");
  });
});

describe("deploy and secrets.required (wrangler.jsonc), against the fake Cloud", () => {
  const main = join(import.meta.dir, "main.ts");
  let config: string;
  let project: string;
  const run = async (args: string[], env: Record<string, string>) => {
    const child = Bun.spawn([process.execPath, main, ...args], {
      cwd: project,
      env: {
        ...process.env,
        SPROUTBOAT_CONFIG_DIR: config,
        SPROUTBOAT_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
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
  const writeWrangler = (required: string[] | undefined, extra = "") =>
    writeFile(
      join(project, "wrangler.jsonc"),
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-11-23", "account_id": "x", ${
        required === undefined ? "" : `"secrets": { "required": ${JSON.stringify(required)} },`
      } ${extra} "workers_dev": true }`,
    );
  beforeEach(async () => {
    config = await mkdtemp(join(tmpdir(), "sb-req-cfg-"));
    project = await mkdtemp(join(tmpdir(), "sb-req-proj-"));
    await mkdir(join(project, "src"));
    await writeFile(
      join(project, "src", "index.js"),
      "export default { fetch(request, env) { return new Response(env.API_KEY ?? 'none'); } };\n",
    );
  });
  afterEach(async () => {
    await rm(config, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });
  async function withCloud(
    options: FakeOptions,
    body: (cloud: ReturnType<typeof startFakeCloud>, env: Record<string, string>) => Promise<void>,
  ) {
    const cloud = startFakeCloud({ teamKey: true, ...options });
    try {
      await body(cloud, { SPROUTBOAT_API_URL: cloud.url, SPROUTBOAT_API_TOKEN: FAKE_KEY });
    } finally {
      cloud.stop();
    }
  }
  const specOf = (cloud: ReturnType<typeof startFakeCloud>, at: number) =>
    jsonObject(cloud.buildRequests[at]?.spec ?? null) ?? {};
  /** Nothing was uploaded, built or written: only reads reached the Cloud. */
  const untouched = (cloud: ReturnType<typeof startFakeCloud>) => {
    expect(cloud.buildRequests).toEqual([]);
    expect(cloud.calls.filter((c) => c.method !== "GET")).toEqual([]);
  };

  test("an app that exists and lacks a required secret: refused with Wrangler's words, before anything is built or uploaded", async () => {
    await writeWrangler(["API_KEY", "HELD"]);
    await withCloud({ appExists: true, existingSecrets: { HELD: "x" } }, async (cloud, env) => {
      const out = await run(["deploy"], env);
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("The following required secrets have not been set: API_KEY\n");
      expect(out.stderr).not.toContain("HELD,");
      expect(out.stderr).toContain("Use `sproutboat secrets put <NAME>` to set secrets before deploying");
      expect(out.stderr).toContain("--secrets-file <path-to-file>");
      expect(out.stdout).not.toContain("✓ bundled");
      untouched(cloud);
    });
  });

  test("a first deploy has nowhere to put a secret: the message says so and names --secrets-file", async () => {
    await writeWrangler(["API_KEY"]);
    await withCloud({ appExists: false }, async (cloud, env) => {
      const out = await run(["deploy"], env);
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("This app does not exist yet, so secrets cannot be set in advance");
      expect(out.stderr).toContain("sproutboat deploy --secrets-file <path-to-file>");
      untouched(cloud);
    });
  });

  test("--dry-run never fails on a missing required secret, as in Wrangler: it says so and stops before the upload", async () => {
    await writeWrangler(["API_KEY"]);
    for (const appExists of [true, false]) {
      await withCloud({ appExists }, async (cloud, env) => {
        const out = await run(["deploy", "--dry-run"], env);
        expect(out.code).toBe(0);
        expect(out.stderr).toContain("the secret API_KEY is declared but not set");
        untouched(cloud);
      });
    }
  });

  test("--secrets-file satisfies it, on a first deploy too: the list goes up in the spec and the value in the build, never in the spec", async () => {
    await writeWrangler(["API_KEY"]);
    await writeFile(join(project, "prod.vars"), "API_KEY=value-from-file\n");
    await withCloud({ appExists: false }, async (cloud, env) => {
      const out = await run(["deploy", "--secrets-file", join(project, "prod.vars")], env);
      expect(out.code).toBe(0);
      expect(cloud.buildRequests[0]).toMatchObject({ kind: "bundle", spec: { required_secrets: ["API_KEY"] } });
      expect(JSON.stringify(cloud.buildRequests[0]?.spec)).not.toContain("value-from-file");
      expect(cloud.secrets).toEqual({ API_KEY: "value-from-file" });
      expect(cloud.required).toEqual(["API_KEY"]);
      expect(out.stdout + out.stderr).not.toContain("value-from-file");
    });
  });

  test("an empty value in the file counts as set, as in Wrangler, and is sent", async () => {
    await writeWrangler(["API_KEY"]);
    await writeFile(join(project, "prod.vars"), "API_KEY=\n");
    await withCloud({ appExists: true }, async (cloud, env) => {
      const out = await run(["deploy", "--secrets-file", join(project, "prod.vars")], env);
      expect(out.code).toBe(0);
      expect(out.stderr).not.toContain("have not been set");
      expect(cloud.secrets).toEqual({ API_KEY: "" });
    });
  });

  test("--secrets-file takes JSON as well as dotenv, as in Wrangler: a null leaves the name out, a non-string value is refused", async () => {
    await writeWrangler(["API_KEY"]);
    await writeFile(join(project, "prod.json"), '{ "API_KEY": "from-json", "SKIPPED": null }');
    await withCloud({ appExists: false }, async (cloud, env) => {
      const out = await run(["deploy", "--secrets-file", join(project, "prod.json")], env);
      expect(out.code).toBe(0);
      expect(cloud.secrets).toEqual({ API_KEY: "from-json" });
      expect(out.stdout + out.stderr).not.toContain("from-json");
    });
    await writeFile(join(project, "bad.json"), '{ "API_KEY": 1 }');
    await withCloud({ appExists: true }, async (cloud, env) => {
      const out = await run(["deploy", "--secrets-file", join(project, "bad.json")], env);
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("the value of API_KEY is not a string");
      untouched(cloud);
    });
  });

  test("a secret the app holds satisfies it; the list rides in the spec, and a config that stops requiring clears it", async () => {
    await writeWrangler(["API_KEY"]);
    await withCloud({ appExists: true, existingSecrets: { API_KEY: "held-value" } }, async (cloud, env) => {
      expect((await run(["deploy"], env)).code).toBe(0);
      expect(cloud.buildRequests[0]).toMatchObject({ spec: { required_secrets: ["API_KEY"] } });
      expect(cloud.required).toEqual(["API_KEY"]);
      await writeWrangler(undefined);
      expect((await run(["deploy"], env)).code).toBe(0);
      expect("required_secrets" in specOf(cloud, 1)).toBe(false); // absent: the Cloud clears the list, and an older Cloud is not sent a key it refuses
      expect(cloud.required).toEqual([]);
    });
  });

  test("--env: each environment says its own list (secrets is not inherited), as in Wrangler", async () => {
    await writeWrangler(
      ["TOP_ONLY"],
      `"env": { "staging": { "name": "hello-staging", "secrets": { "required": ["STAGING_KEY"] } } },`,
    );
    await withCloud({ appExists: true, existingSecrets: { TOP_ONLY: "x" } }, async (cloud, env) => {
      const staging = await run(["deploy", "--env", "staging"], env);
      expect(staging.code).toBe(1);
      expect(staging.stderr).toContain("have not been set: STAGING_KEY\n");
      expect(staging.stderr).not.toContain("TOP_ONLY");
      const top = await run(["deploy", "--dry-run"], env);
      expect(top.code).toBe(0);
      untouched(cloud);
    });
  });

  test("with no secret:list nothing is known locally: the deploy goes up and the Cloud's refusal is shown in the same words", async () => {
    await writeWrangler(["API_KEY"]);
    await withCloud({ appExists: true, denyPermissions: ["secret:list"] }, async (cloud, env) => {
      const out = await run(["deploy"], env);
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("The following required secrets have not been set: API_KEY\n");
      expect(out.stderr).toContain("Use `sproutboat secrets put <NAME>`");
      expect(out.stderr).not.toContain("HTTP 409");
      expect(cloud.buildRequests).toEqual([]);
    });
  });

  test("a Cloud that predates the list refuses it by name: the deploy stops and says so, instead of dropping the guard", async () => {
    await writeWrangler(["API_KEY"]);
    await withCloud(
      { appExists: true, existingSecrets: { API_KEY: "x" }, legacyRequiredSecrets: true },
      async (_cloud, env) => {
        const out = await run(["deploy"], env);
        expect(out.code).toBe(1);
        expect(out.stderr).toContain("this Cloud does not know secrets.required yet");
      },
    );
  });

  test("the legacy sproutboat.jsonc keeps its warning: its `secrets` says what to bind, so nothing is refused or sent as required", async () => {
    await rm(join(project, "wrangler.jsonc"), { force: true });
    await writeFile(
      join(project, "sproutboat.jsonc"),
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-09-07", "secrets": ["API_KEY"], "account": "acme" }`,
    );
    await withCloud({ appExists: true }, async (cloud, env) => {
      const out = await run(["deploy"], env);
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("the secret API_KEY is declared but not set");
      expect("required_secrets" in specOf(cloud, 0)).toBe(false);
    });
  });

  test("a delete of a required secret is refused by the Cloud and shown without an HTTP status; others delete", async () => {
    await writeWrangler(["API_KEY"]);
    await withCloud(
      { appExists: true, existingSecrets: { API_KEY: "x", OTHER: "y" }, requiredSecrets: ["API_KEY"] },
      async (cloud, env) => {
        const refused = await run(["secrets", "delete", "API_KEY", "--no-deploy"], env);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("API_KEY is listed under secrets.required by the live version");
        expect(refused.stderr).not.toContain("HTTP 409");
        expect(cloud.secrets).toEqual({ API_KEY: "x", OTHER: "y" });
        expect((await run(["secrets", "delete", "OTHER", "--no-deploy"], env)).code).toBe(0);
        expect(cloud.secrets).toEqual({ API_KEY: "x" });
      },
    );
  });
});

describe("types and prepare-out follow secrets.required", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-req-types-"));
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src", "index.js"), "export default { fetch() { return new Response('x'); } };\n");
    await writeFile(
      join(dir, "wrangler.jsonc"),
      `{ "name": "typed", "main": "src/index.js", "compatibility_date": "2026-11-23",
         "vars": { "GREETING": "hi" },
         "secrets": { "required": ["TOP_KEY"] },
         "env": { "staging": { "vars": { "GREETING": "hi" }, "secrets": { "required": ["STAGING_KEY"] } } } }`,
    );
    // A .dev.vars entry the config does not require: Wrangler leaves it out of the types when secrets.required is defined.
    await writeFile(join(dir, ".dev.vars"), "TOP_KEY=1\nSTAGING_KEY=2\nSTRAY=3\n");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const types = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "types", ...args], {
      cwd: dir,
      env: { ...process.env, NO_COLOR: "1", SPROUTBOAT_NO_UPDATE_CHECK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await child.exited;
    return { code, text: await Bun.file(join(dir, "worker-configuration.d.ts")).text() };
  };

  test("the Env interface lists the required secrets of the environment asked for, and nothing inferred from .dev.vars", async () => {
    const top = await types();
    expect(top.code).toBe(0);
    expect(top.text).toContain("TOP_KEY: string;");
    expect(top.text).not.toContain("STAGING_KEY");
    expect(top.text).not.toContain("STRAY");
    const staging = await types("--env", "staging");
    expect(staging.text).toContain("STAGING_KEY: string;");
    expect(staging.text).not.toContain("TOP_KEY");
  });
});

describe("the legacy upload cannot carry required secrets", () => {
  test("with no secret:list the app's secrets are unknown: the CLI does not refuse on a guess, the legacy upload goes up and the Cloud answers", async () => {
    const config = await mkdtemp(join(tmpdir(), "sb-req-legacy2-cfg-"));
    const dir = await mkdtemp(join(tmpdir(), "sb-req-legacy2-"));
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src", "index.js"), "export default { fetch() { return new Response('x'); } };\n");
    await writeFile(
      join(dir, "wrangler.jsonc"),
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-11-23", "secrets": { "required": ["API_KEY"] } }`,
    );
    await writeFile(join(dir, "prod.vars"), "API_KEY=value-from-file\n");
    const cloud = startFakeCloud({
      teamKey: true,
      appExists: true,
      denyPermissions: ["secret:list"],
      build: { mode: "no-bundle-builder" },
    });
    try {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "main.ts"), "deploy", "--secrets-file", join(dir, "prod.vars")],
        {
          cwd: dir,
          env: {
            ...process.env,
            SPROUTBOAT_CONFIG_DIR: config,
            SPROUTBOAT_NO_UPDATE_CHECK: "1",
            NO_COLOR: "1",
            SPROUTBOAT_API_URL: cloud.url,
            SPROUTBOAT_API_TOKEN: FAKE_KEY,
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(stderr).not.toContain("cannot come with it");
      // The legacy upload went up (the CLI did not guess) and the Cloud, which sees no secret with it, gave its own refusal.
      expect(stderr).toContain("The following required secrets have not been set: API_KEY");
    } finally {
      cloud.stop();
      await rm(config, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a Cloud with no bundle builder falls back to the legacy upload, which sets --secrets-file values after the build: refused up front, not as a Cloud 'not set'", async () => {
    const config = await mkdtemp(join(tmpdir(), "sb-req-legacy-cfg-"));
    const dir = await mkdtemp(join(tmpdir(), "sb-req-legacy-"));
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src", "index.js"), "export default { fetch() { return new Response('x'); } };\n");
    await writeFile(
      join(dir, "wrangler.jsonc"),
      `{ "name": "hello", "main": "src/index.js", "compatibility_date": "2026-11-23", "secrets": { "required": ["API_KEY"] } }`,
    );
    await writeFile(join(dir, "prod.vars"), "API_KEY=value-from-file\n");
    const cloud = startFakeCloud({ teamKey: true, appExists: true, build: { mode: "no-bundle-builder" } });
    try {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "main.ts"), "deploy", "--secrets-file", join(dir, "prod.vars")],
        {
          cwd: dir,
          env: {
            ...process.env,
            SPROUTBOAT_CONFIG_DIR: config,
            SPROUTBOAT_NO_UPDATE_CHECK: "1",
            NO_COLOR: "1",
            SPROUTBOAT_API_URL: cloud.url,
            SPROUTBOAT_API_TOKEN: FAKE_KEY,
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code).toBe(1);
      expect(stderr).toContain("this deploy uses the legacy upload");
      expect(stderr).toContain("the required secrets API_KEY cannot come with it");
      expect(stderr).not.toContain("have not been set");
      expect(cloud.buildRequests).toEqual([]);
      expect(cloud.secrets).toEqual({});
    } finally {
      cloud.stop();
      await rm(config, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });
});
