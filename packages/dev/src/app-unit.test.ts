import { expect, test } from "bun:test";
import { composeStandaloneA21, SHARED_PRELUDE_FILE } from "@sproutboat/toolchain/a21";
import { EMPTY_BINDINGS } from "@sproutboat/runtime";
import { isAppUnit, splitAppUnit } from "./app-unit";
import { loadPrelude, wrapNativeFetchHandler } from "./compile";

async function split(source: string, appName = "hello") {
  const prelude = await loadPrelude("embedded");
  const wrapped = wrapNativeFetchHandler(
    source,
    prelude,
    { G: "v" },
    EMPTY_BINDINGS,
    undefined,
    "2026-10-01",
    appName,
    undefined,
    "embedded",
  );
  return splitAppUnit(composeStandaloneA21(wrapped).sharedPrelude);
}

const handler = (text: string) => `export default { fetch() { return new Response("${text}"); } };`;

test("the app, its name and its port leave the runtime's module, which is the same for every app", async () => {
  const one = await split(handler("first text"), "one");
  const two = await split(`const extra = [1, 2].map(String);\n${handler("a much longer text")}`, "two");
  expect(one.files[SHARED_PRELUDE_FILE]).toBe(two.files[SHARED_PRELUDE_FILE]!);
  expect(one.files[SHARED_PRELUDE_FILE]).not.toContain("first text");
  expect(one.files["worker.js"]).toContain("first text");
  expect(one.files["worker.js"]).toStartWith(`import "./${SHARED_PRELUDE_FILE}";\n`);
  expect(one.appConfig).toContain('return "one";');
  expect(one.appConfig).toMatch(/double sb_standalone_port = \d+;/);
});

test("an app that contains the wrapper's own last lines is cut at the wrapper's", async () => {
  const fake = "globalThis.__forkHandler = { fetch(request) { return __sbEntry(__sbUserHandlers, request); } };";
  const app = await split(`const text = \`\n${fake}\n\`;\n${handler("after the fake")}`);
  expect(app.files["worker.js"]).toContain("after the fake");
  expect(app.files[SHARED_PRELUDE_FILE]).not.toContain("after the fake");
});

test("a composed module without the boundary is an error, not a wrong split", () => {
  expect(() => splitAppUnit("globalThis.x = 1;\n")).toThrow("no boundary");
});

test("isAppUnit knows the app's units, whole and in parts", () => {
  for (const name of ["worker.js.t3ophs.c", "worker.js.t3ophs.part1.c", "porf_main.c", "sb_app_config.c"])
    expect(isAppUnit(name)).toBe(true);
  for (const name of ["shared-prelude.js.1joeul.part3.c", "porf_runtime.c", "porf_builtins.part0.c", "porf_server.cpp"])
    expect(isAppUnit(name)).toBe(false);
});
