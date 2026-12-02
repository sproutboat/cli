import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareTarballs, describeDiff, isSame } from "./check-published-package";

let root: string;

async function tarball(name: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, `${name}-src`, "package");
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  const out = join(root, `${name}.tgz`);
  const tar = Bun.spawn(["tar", "-czf", out, "-C", join(root, `${name}-src`), "package"]);
  expect(await tar.exited).toBe(0);
  return out;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-published-check-test-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

test("the same files pack to the same package, whatever the tarball bytes are", async () => {
  const a = await tarball("same-a", { "package.json": "{}", "src/index.ts": "export {}" });
  await Bun.sleep(1100); // different mtimes, so different tarball bytes
  const b = await tarball("same-b", { "package.json": "{}", "src/index.ts": "export {}" });
  expect(isSame(await compareTarballs(a, b))).toBe(true);
});

test("a changed, added or missing file is a difference that names the file", async () => {
  const published = await tarball("old", { "package.json": "{}", "src/engine.ts": "old", "src/gone.ts": "x" });
  const local = await tarball("new", { "package.json": "{}", "src/engine.ts": "new", "src/added.ts": "y" });
  const diff = await compareTarballs(local, published);
  expect(isSame(diff)).toBe(false);
  expect(diff).toEqual({
    changed: ["package/src/engine.ts"],
    onlyLocal: ["package/src/added.ts"],
    onlyPublished: ["package/src/gone.ts"],
  });
  expect(describeDiff(diff)).toContain("changed: package/src/engine.ts");
});

test("a tarball that cannot be read fails the comparison", async () => {
  const good = await tarball("good", { "package.json": "{}" });
  await writeFile(join(root, "broken.tgz"), "not a tarball");
  await expect(compareTarballs(good, join(root, "broken.tgz"))).rejects.toThrow("tar could not read");
});
