import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLITE_SHA256, SQLITE_VERSION } from "./sqlite";

/** Runs one step in a child with its own cache and an empty PATH, and returns what it rejected with. */
async function failure(cache: string, call: string): Promise<string> {
  const script = join(cache, "step.ts");
  await writeFile(
    script,
    `import { ensureBearssl } from ${JSON.stringify(join(import.meta.dir, "../packages/dev/src/bearssl.ts"))};
import { ensureSqliteObject } from ${JSON.stringify(join(import.meta.dir, "sqlite.ts"))};
try { await ${call}; console.log("built"); } catch (error) { console.log((error as Error).message); }
`,
  );
  const child = Bun.spawn([process.execPath, script], {
    env: { PATH: join(cache, "empty"), SPROUTBOAT_TOOLCHAIN_CACHE: cache },
    stdout: "pipe",
    stderr: "ignore",
    timeout: 20_000,
  });
  return new Response(child.stdout).text();
}

async function withCache(run: (cache: string) => Promise<void>): Promise<void> {
  const cache = await mkdtemp(join(tmpdir(), "sb-missing-tool-"));
  try {
    await run(cache);
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}

test("a compiler that is not installed rejects the SQLite build with its name", () =>
  withCache(async (cache) => {
    const dir = join(cache, `sqlite-${SQLITE_VERSION}`);
    const source = "int sqlite3_stub;\n";
    await mkdir(dir);
    await writeFile(join(dir, "sqlite3.c"), source);
    await writeFile(
      join(dir, ".sproutboat-source"),
      JSON.stringify({ archiveSha256: SQLITE_SHA256, sourceSha256: createHash("sha256").update(source).digest("hex") }),
    );
    const output = await failure(cache, `ensureSqliteObject({ target: "linux-x86_64", zigBin: "no-such-zig" })`);
    expect(output).toContain("could not compile SQLite for linux-x86_64");
    expect(output).toContain("no-such-zig");
  }));

test("a missing tar rejects the BearSSL unpack with its name", () =>
  withCache(async (cache) => {
    const output = await failure(cache, `ensureBearssl({ target: "host" })`);
    expect(output).toContain("could not unpack BearSSL");
    expect(output).toContain('"tar"');
  }));
