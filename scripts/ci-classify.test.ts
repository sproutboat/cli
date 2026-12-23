import { describe, expect, test } from "bun:test";
import { RULES, classify, type Source } from "./ci-classify";

type Tree = Partial<Record<string, string>>;
type Deps = Partial<Record<string, string>>;

interface Over {
  version?: string;
  scripts?: Deps;
  dependencies?: Deps;
  optionalDependencies?: Deps;
}

type Workspaces = Partial<Record<string, { name: string; version: string; dependencies?: Deps }>>;
type Resolved = Partial<Record<string, string[]>>;

function source(base: Tree, head: Tree): Source {
  const tree = (rev: string) => (rev === "base" ? base : head);
  return {
    list: (rev) => Object.keys(tree(rev)),
    read: (rev, path) => tree(rev)[path] ?? null,
  };
}

const pkg = (over: Over) => JSON.stringify({ name: "sproutboat", version: "0.74.1", ...over }, null, 2);
const dev = (over: Over) => JSON.stringify({ name: "@sproutboat/dev", version: "0.1.1", ...over }, null, 2);
const lock = (workspaces: Workspaces, packages: Resolved = {}) =>
  `{\n  "lockfileVersion": 1,\n  "workspaces": ${JSON.stringify(workspaces)},\n  "packages": ${JSON.stringify(packages)},\n}\n`;

function run(files: string[], base: Tree, head: Tree) {
  return classify(files, "base", "head", source(base, head), RULES);
}

describe("ci-classify", () => {
  test("a changelog line is light", () => {
    const v = run(["CHANGELOG.md"], { "CHANGELOG.md": "a" }, { "CHANGELOG.md": "b" });
    expect(v).toMatchObject({ code: true, light: true });
  });

  test("docs only skips everything", () => {
    const v = run(["docs/a.md", "AGENTS.md"], {}, {});
    expect(v).toMatchObject({ code: false, light: false });
  });

  test("docs next to a changelog is light, not docs only", () => {
    expect(run(["docs/a.md", "CHANGELOG.md"], {}, {})).toMatchObject({ code: true, light: true });
  });

  test("an empty diff is code", () => {
    expect(run([], {}, {})).toMatchObject({ code: true, light: false });
  });

  test("a source file is code", () => {
    expect(run(["CHANGELOG.md", "src/main.ts"], {}, {})).toMatchObject({ light: false });
  });

  test("any change under .github is code", () => {
    expect(run([".github/workflows/ci.yml"], {}, {})).toMatchObject({ code: true, light: false });
    expect(run([".github/scripts/x.ts", "CHANGELOG.md"], {}, {})).toMatchObject({ light: false });
  });

  test("a version field alone is light", () => {
    const v = run(["package.json"], { "package.json": pkg({}) }, { "package.json": pkg({ version: "0.75.0" }) });
    expect(v).toMatchObject({ light: true });
  });

  test("a changed script, file list or external range is code", () => {
    const base = { "package.json": pkg({ scripts: { a: "x" }, dependencies: { zod: "^3.0.0" } }) };
    expect(
      run(["package.json"], base, { "package.json": pkg({ scripts: { a: "y" }, dependencies: { zod: "^3.0.0" } }) })
        .light,
    ).toBe(false);
    expect(
      run(["package.json"], base, { "package.json": pkg({ scripts: { a: "x" }, dependencies: { zod: "^3.1.0" } }) })
        .light,
    ).toBe(false);
    expect(
      run(["package.json"], base, {
        "package.json": pkg({ scripts: { a: "x" }, dependencies: { zod: "^3.0.0", hono: "^4" } }),
      }).light,
    ).toBe(false);
  });

  test("a version bump moves a pin to this repository's own package", () => {
    const base = {
      "package.json": pkg({ optionalDependencies: { "@sproutboat/dev": "0.1.1" } }),
      "packages/dev/package.json": dev({}),
    };
    const head = {
      "package.json": pkg({ version: "0.75.0", optionalDependencies: { "@sproutboat/dev": "0.1.2" } }),
      "packages/dev/package.json": dev({ version: "0.1.2" }),
    };
    expect(run(["package.json", "packages/dev/package.json"], base, head).light).toBe(true);
  });

  test("a pin to an own package that its new version does not match is code", () => {
    const base = {
      "package.json": pkg({ dependencies: { "@sproutboat/dev": "0.1.1" } }),
      "packages/dev/package.json": dev({}),
    };
    const head = {
      "package.json": pkg({ dependencies: { "@sproutboat/dev": "0.1.9" } }),
      "packages/dev/package.json": dev({ version: "0.1.2" }),
    };
    expect(run(["package.json"], base, head).light).toBe(false);
  });

  test("a pin to an external package that a release moves is code", () => {
    const base = { "package.json": pkg({ dependencies: { "@sproutboat/runtime": "^0.52.0" } }) };
    const head = { "package.json": pkg({ version: "0.75.0", dependencies: { "@sproutboat/runtime": "^0.52.1" } }) };
    expect(run(["package.json"], base, head).light).toBe(false);
  });

  test("a new or deleted package.json is code", () => {
    expect(run(["packages/dev/package.json"], {}, { "packages/dev/package.json": dev({}) }).light).toBe(false);
    expect(run(["packages/dev/package.json"], { "packages/dev/package.json": dev({}) }, {}).light).toBe(false);
  });

  test("bun.lock: only workspace version lines is light", () => {
    const ws = (version: string) => ({
      "": { name: "sproutboat", version },
      "packages/dev": { name: "@sproutboat/dev", version: "0.1.1" },
    });
    const packages = { zod: ["zod@3.0.0", "sha512-aaa"] };
    expect(
      run(["bun.lock"], { "bun.lock": lock(ws("0.74.1"), packages) }, { "bun.lock": lock(ws("0.75.0"), packages) })
        .light,
    ).toBe(true);
  });

  test("bun.lock: a resolved package change is code", () => {
    const ws = { "": { name: "sproutboat", version: "0.74.1" } };
    const a = lock(ws, { zod: ["zod@3.0.0", "sha512-aaa"] });
    const b = lock(ws, { zod: ["zod@3.0.1", "sha512-bbb"] });
    expect(run(["bun.lock"], { "bun.lock": a }, { "bun.lock": b }).light).toBe(false);
  });

  test("bun.lock: a changed range in the workspaces section is code", () => {
    const a = lock({ "": { name: "sproutboat", version: "1.0.0", dependencies: { zod: "^3.0.0" } } });
    const b = lock({ "": { name: "sproutboat", version: "1.0.0", dependencies: { zod: "^3.1.0" } } });
    expect(run(["bun.lock"], { "bun.lock": a }, { "bun.lock": b }).light).toBe(false);
  });

  test("a bun.lock that does not parse is code", () => {
    expect(run(["bun.lock"], { "bun.lock": "{" }, { "bun.lock": "{" }).light).toBe(false);
  });

  test("SURFACE.md next to a version bump is light (surface.test.ts checks it)", () => {
    const v = run(
      ["package.json", "SURFACE.md"],
      { "package.json": pkg({}) },
      { "package.json": pkg({ version: "0.75.0" }) },
    );
    expect(v.light).toBe(true);
  });

  test("a pin to an own package that loosens its range is code, with or without a version bump", () => {
    const dep = (spec: string) => ({
      "packages/app/package.json": pkg({ name: "@sproutboat/app", dependencies: { "@sproutboat/dev": spec } }),
    });
    const bumped = { "packages/dev/package.json": dev({ version: "0.1.2" }) };
    const same = { "packages/dev/package.json": dev({}) };
    const files = ["packages/app/package.json", "packages/dev/package.json"];
    expect(run(files, { ...dep("^0.1.1"), ...same }, { ...dep(">=0"), ...bumped }).light).toBe(false);
    expect(run(files, { ...dep("0.1.1"), ...same }, { ...dep("*"), ...bumped }).light).toBe(false);
    expect(run(files, { ...dep("0.1.1"), ...same }, { ...dep("0.1.2"), ...bumped }).light).toBe(true);
    const candidate = { "packages/dev/package.json": dev({ version: "0.1.2-rc.1" }) };
    expect(run(files, { ...dep("0.1.1"), ...same }, { ...dep("0.1.2-rc.1"), ...candidate }).light).toBe(true);
    expect(run(files, { ...dep("0.1.2-rc.1"), ...candidate }, { ...dep("0.1.2"), ...bumped }).light).toBe(true);
    expect(run(files, { ...dep("^0.1.0"), ...same }, { ...dep("^0.1.2"), ...bumped }).light).toBe(true);
    expect(run(files, { ...dep("^0.1.1"), ...same }, { ...dep("^0.1.2 || ^0.2.0"), ...bumped }).light).toBe(false);
    expect(run(files, { ...dep("^0.1.1"), ...same }, { ...dep("*"), ...same }).light).toBe(false);
    expect(run(files, { ...dep("^0.1.1"), ...same }, { ...dep("^0.1.2"), ...same }).light).toBe(false);
  });
});
