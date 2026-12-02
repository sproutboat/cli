import { expect, test } from "bun:test";
import { resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");

test("node: importing the package works, and using it fails with a typed error that says to run with Bun", async () => {
  const node = Bun.which("node");
  if (node === null) return;
  const child = Bun.spawn(
    [
      node,
      "--input-type=module",
      "-e",
      `import { createDevEngine, checkDevToolchain, DevEngineUnavailable, ENGINE_API } from "@sproutboat/dev";
const report = await checkDevToolchain();
const error = await createDevEngine({ stateDir: "s", buildDir: "b" }).catch((e) => e);
console.log(JSON.stringify({ api: ENGINE_API, ok: report.ok, typed: error instanceof DevEngineUnavailable, reason: error.reason, fix: error.fix }));`,
    ],
    { cwd: REPO, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code, err).toBe(0);
  const seen = JSON.parse(out);
  expect(seen).toMatchObject({ api: 1, ok: false, typed: true, reason: "not-bun" });
  expect(seen.fix).toContain("Bun");
});
