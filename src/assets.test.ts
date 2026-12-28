import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { contentType, isSproutFirst, walkAssets } from "./assets";

test("contentType maps known extensions, defaults to octet-stream", () => {
  expect(contentType("index.html")).toBe("text/html; charset=utf-8");
  expect(contentType("app.CSS")).toBe("text/css; charset=utf-8");
  expect(contentType("logo.png")).toBe("image/png");
  expect(contentType("archive.tar")).toBe("application/octet-stream");
  expect(contentType("noext")).toBe("application/octet-stream");
});

test("isSproutFirst: boolean short-circuits; patterns match with negation", () => {
  expect(isSproutFirst(true, "/anything")).toBe(true);
  expect(isSproutFirst(false, "/anything")).toBe(false);
  expect(isSproutFirst(["/api/*"], "/api/users")).toBe(true);
  expect(isSproutFirst(["/api/*"], "/index.html")).toBe(false);
  expect(isSproutFirst(["/api/*", "!/api/docs/*"], "/api/docs/intro")).toBe(false);
  expect(isSproutFirst(["/api/**"], "/api/a/b/c")).toBe(true);
  expect(isSproutFirst(["/api/*"], "/api/a/b")).toBe(false); // single * stays in a segment
});

test("walkAssets hashes every file under a directory, posix keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-walk-"));
  mkdirSync(join(dir, "css"));
  writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
  writeFileSync(join(dir, "css", "app.css"), "body{}");
  mkdirSync(join(dir, ".well-known"));
  writeFileSync(join(dir, ".well-known", "security.txt"), "Contact: x");
  writeFileSync(join(dir, ".DS_Store"), "skip me");
  const files = walkAssets(dir);
  // Dotfiles are uploaded (a site's /.well-known/), except the names the assets package never uploads.
  expect(Object.keys(files).sort()).toEqual(["/.well-known/security.txt", "/css/app.css", "/index.html"]);
  expect(files["/index.html"]).toMatchObject({ size: 11, type: "text/html; charset=utf-8" });
  expect(files["/index.html"].hash).toMatch(/^[0-9a-f]{64}$/);
  rmSync(dir, { recursive: true, force: true });
});

/** The keys walkAssets publishes from a folder with these files and this `.assetsignore`. */
function published(rules: string | Uint8Array, paths: string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "sb-ignore-"));
  try {
    writeFileSync(join(dir, ".assetsignore"), rules);
    for (const path of paths) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), path);
    }
    return Object.keys(walkAssets(dir)).sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// [what, .assetsignore, files left out, files published]
test.each<[string, string, string[], string[]]>([
  ["a character class", "key[0-9].pem", ["key1.pem", "sub/key2.pem"], ["keyx.pem"]],
  ["a negated class", "key[!0-9].pem\ndb[^0-9].sql", ["keya.pem", "dba.sql"], ["key1.pem", "db1.sql"]],
  ["escaped brackets", "backup\\[1\\].sql", ["backup[1].sql"], ["backup1.sql"]],
  ["brackets, not escaped, as a class", "[id].html", ["i.html"], ["[id].html"]],
  [
    "other escapes",
    "\\#draft\n\\!keep\nwhy\\?.txt\n\\*.map",
    ["#draft", "!keep", "why?.txt", "*.map"],
    ["whyx.txt", "a.map"],
  ],
  ["letter case", "secret.pem", ["Secret.PEM"], ["public.pem"]],
  ["a byte order mark", "\uFEFFsecret.txt\r\n# note\r\n", ["secret.txt"], ["note.txt"]],
  ["a re-include", "*.log\n!keep.log", ["a.log", "d/b.log"], ["keep.log", "d/keep.log"]],
  ["a re-include in a folder", "docs/*\n!docs/keep.txt", ["docs/a.txt", "docs/d/b.txt"], ["docs/keep.txt"]],
  ["no re-include under an excluded folder", "docs/\n!docs/keep.txt", ["docs/a.txt", "docs/keep.txt"], ["docs.txt"]],
  ["everything but one file", "*\n!index.html", ["a.txt", "d/index.html"], ["index.html"]],
  ["anchoring", "/root.txt\nsub/x.txt", ["root.txt", "sub/x.txt"], ["d/root.txt", "d/sub/x.txt"]],
  ["**", "**/logs\na/**/b\nabc/**", ["d/logs/1", "a/b", "a/x/y/b", "abc/y/z"], ["logsx", "a/xb", "abcd"]],
  ["a trailing slash", "build/", ["build/x", "sub/build/x"], ["other/build"]],
])(".assetsignore is gitignore syntax: %s", (_what, rules, out, kept) => {
  expect(published(rules, [...out, ...kept])).toEqual(kept.map((path) => `/${path}`).sort());
});

test("an .assetsignore that is not UTF-8 text is refused, not read as no rules", () => {
  const utf16 = new Uint8Array(Buffer.from("\uFEFFsecret.txt\n", "utf16le"));
  expect(() => published(utf16, ["secret.txt"])).toThrow("save it as UTF-8");
});
