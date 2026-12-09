import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
