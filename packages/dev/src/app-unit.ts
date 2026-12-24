import { SHARED_PRELUDE_FILE } from "@sproutboat/toolchain/a21";

/** The names Porffor's app-unit ordering keys on: every module that is not the runtime's or the shared prelude is the app's. */
const APP_FILE = "worker.js";
export const APP_CONFIG_UNIT = "sb_app_config.c";

export type AppUnitSources = {
  /** File name to text. `entry` is the one Porffor is given. */
  files: Record<string, string>;
  entry: string;
  /** C that differs between apps and that the runtime reads through symbols. */
  appConfig: string;
};

const APP_START =
  /\nPorffor\.c`const char\* sb_standalone_app_name\(void\) \{ return ("(?:[^"\\`]|\\.)*"); \}`;\n(?=globalThis\.__sbCompat = )/;
const HANDLER = "\nglobalThis.__forkHandler = { fetch(request) { return __sbEntry(__sbUserHandlers, request); } };\n";
const PORT = /^Porffor\.c`double sb_standalone_port = (\d+);`;\n/;

/**
 * Take the app out of the one module `composeStandaloneA21` makes, into a module of its own that is linked after the runtime.
 * An edit then leaves the runtime's C text as it was. sproutd compiles its apps in the same two modules.
 */
export function splitAppUnit(sharedPrelude: string): AppUnitSources {
  const start = APP_START.exec(sharedPrelude);
  const handlerAt = sharedPrelude.lastIndexOf(HANDLER);
  if (start === null || handlerAt < start.index)
    throw new Error("the composed module has no boundary between the runtime and the app: the wrapper changed");
  const appEnd = handlerAt + HANDLER.length;
  const rest = sharedPrelude.slice(appEnd);
  const port = PORT.exec(rest);
  if (port === null) throw new Error("the composed module has no baked port after the app: the toolchain changed");
  return {
    entry: "app.js",
    files: {
      [SHARED_PRELUDE_FILE]: `${sharedPrelude.slice(0, start.index)}\n${rest.slice(port[0].length)}`,
      [APP_FILE]: `import "./${SHARED_PRELUDE_FILE}";\n${sharedPrelude.slice(start.index + start[0].length, appEnd)}`,
      "app.js": `import "./${APP_FILE}";\n`,
    },
    appConfig: `const char* sb_standalone_app_name(void) { return ${start[1]}; }\ndouble sb_standalone_port = ${port[1]};\n`,
  };
}

/** Units that hold the app, or tables over the whole program: every edit changes them, so keeping their objects is a waste. */
export const isAppUnit = (file: string): boolean =>
  file.startsWith(`${APP_FILE}.`) || file === "porf_main.c" || file === APP_CONFIG_UNIT;
