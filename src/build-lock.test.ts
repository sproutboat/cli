import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileUnits, inUnitDir } from "./build";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sb-build-lock-"));
  temporary.push(root);
  return root;
}

/** Run `script` until it prints a line, then SIGKILL it: a build that dies in the middle of its compile. */
async function killedAtFirstLine(script: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  await child.stdout.getReader().read();
  child.kill("SIGKILL");
  await child.exited;
}

/** The folders below the unit directory, without the lock beside it. */
const folders = async (unitDir: string) => (await readdir(unitDir)).filter((name) => name.startsWith("build-"));

test("a compiler that outlives its killed build cannot write into a later compile", async () => {
  const root = await scratch();
  const unitDir = join(root, "units");
  const late = join(root, "late");
  await killedAtFirstLine(`
    const { inUnitDir } = await import(${JSON.stringify(join(import.meta.dir, "build.ts"))});
    await inUnitDir(${JSON.stringify(unitDir)}, async (dir) => {
      await Bun.write(dir + "/half.o", "half");
      Bun.spawn(["sh", "-c", 'sleep 1; mkdir -p "$0"; echo old > "$0/unit.o"; echo done > "$1"', dir, ${JSON.stringify(late)}], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      console.log("compiling");
      await Bun.sleep(60_000);
    });
  `);
  const [killed] = await folders(unitDir);
  await rm(`${unitDir}.lock`, { recursive: true }); // a signal the build could handle would have removed it
  await inUnitDir(unitDir, async (dir) => {
    expect(dir).not.toBe(join(unitDir, killed!));
    expect(existsSync(join(dir, "half.o"))).toBe(false);
    await writeFile(join(dir, "unit.o"), "new");
  });
  while (!existsSync(late)) await Bun.sleep(50);
  // the leftover compiler has written by now; the next compile finds the objects of the good one
  await inUnitDir(unitDir, async (dir) => {
    expect(await readFile(join(dir, "unit.o"), "utf8")).toBe("new");
  });
  expect(await folders(unitDir)).toHaveLength(1);
});

test("a good compile leaves its objects for the next one, a failed one does not", async () => {
  const unitDir = join(await scratch(), "units");
  await inUnitDir(unitDir, (dir) => writeFile(join(dir, "unit.o"), "object"));
  const failed = inUnitDir(unitDir, async (dir) => {
    expect(await readFile(join(dir, "unit.o"), "utf8")).toBe("object");
    throw new Error("a unit did not compile");
  });
  expect(await failed.catch((error: Error) => error.message)).toBe("a unit did not compile");
  await inUnitDir(unitDir, async (dir) => {
    expect(existsSync(join(dir, "unit.o"))).toBe(false);
  });
  expect(await folders(unitDir)).toHaveLength(1);
});

test("a good compile leaves its generated source where sproutd's build scripts read it", async () => {
  const unitDir = join(await scratch(), "units");
  const source = () => readFile(join(unitDir, "sprout.generated.js"), "utf8");
  await compileUnits(unitDir, (path) => writeFile(path, "first"));
  expect(await source()).toBe("first");
  await compileUnits(unitDir, (path) => writeFile(path, "second"));
  expect(await source()).toBe("second");
  const failed = compileUnits(unitDir, async (path) => {
    await writeFile(path, "broken");
    throw new Error("a unit did not compile");
  });
  expect(await failed.catch((error: Error) => error.message)).toBe("a unit did not compile");
  expect(await source()).toBe("second");
});
