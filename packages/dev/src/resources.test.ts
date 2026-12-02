import { expect, test } from "bun:test";
import { pinnedResourceId, resourceFile } from "./resources";

test("resources: safe ids are kept, unsafe ones are escaped one-to-one", () => {
  expect(pinnedResourceId("my-db_1.v2")).toBe("my-db_1.v2");
  expect(pinnedResourceId("dev:abc")).toBe("dev~3a~abc");
  expect(pinnedResourceId("a/b")).toBe("a~2f~b");
  // `~` is escaped too, so an id that already looks like an escape cannot meet another id.
  expect(pinnedResourceId("dev~3a~abc")).toBe("dev~7e~3a~7e~abc");
  expect(pinnedResourceId("dev:abc")).not.toBe(pinnedResourceId("dev~3a~abc"));
});

test("resources: no id can name a path outside the resource directory", () => {
  for (const id of [".", "..", "../x", "a/../../b", "/etc/passwd", "a\\b"]) {
    const file = resourceFile("/state", id);
    expect(file.startsWith("/state/resources/")).toBe(true);
    expect(file.slice("/state/resources/".length)).not.toContain("/");
    expect(file.endsWith(".sqlite")).toBe(true);
  }
  expect(pinnedResourceId("..")).toBe("~2e~~2e~");
  expect(() => pinnedResourceId("")).toThrow();
});
