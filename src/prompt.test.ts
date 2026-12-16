import { afterAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_KEY, startFakeCloud } from "./cloud-fake";
import { formatFailure, INIT_CANCEL_WAYS, initNeedsTemplate, TEAM_CANCEL_WAYS, teamChoiceFailure } from "./failure";
import {
  parsePromptKeys,
  promptList,
  reduceListKey,
  reduceTextKey,
  type ListState,
  type PromptInput,
  type PromptIo,
  type TextState,
} from "./prompt";
import { listTemplates } from "./templates";

const MAIN = join(import.meta.dir, "main.ts");
const SIDE_KEY = "sbk_sidekey0123456789";

class ExitError extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

class FakeInput implements PromptInput {
  isTTY = true;
  rawModes: boolean[] = [];
  private emitter = new EventEmitter();
  setRawMode(mode: boolean) {
    this.rawModes.push(mode);
  }
  listen(onData: (chunk: Buffer) => void, onEnd: () => void): () => void {
    const data = (chunk: Buffer) => onData(chunk);
    this.emitter.on("data", data);
    this.emitter.on("end", onEnd);
    return () => {
      this.emitter.off("data", data);
      this.emitter.off("end", onEnd);
    };
  }
  emitData(data: string) {
    for (const listener of this.emitter.listeners("data")) listener(Buffer.from(data));
  }
  emitEnd() {
    for (const listener of this.emitter.listeners("end")) listener();
  }
}

function fakeIo(interactive = true) {
  const input = new FakeInput();
  input.isTTY = interactive;
  let outputText = "";
  let errorText = "";
  let exitCode: number | undefined;
  const output = {
    isTTY: interactive,
    write(text: string) {
      outputText += text;
    },
  };
  const error = {
    isTTY: interactive,
    write(text: string) {
      errorText += text;
    },
  };
  const io: PromptIo = {
    input,
    output,
    error,
    env: { NO_COLOR: "1" },
    exit: (code) => {
      exitCode = code;
      throw new ExitError(code);
    },
  };
  return {
    io,
    input,
    output,
    error,
    get outputText() {
      return outputText;
    },
    get errorText() {
      return errorText;
    },
    get exitCode() {
      return exitCode;
    },
  };
}

describe("prompt keys", () => {
  test("parse arrows, enter, backspace, characters, Ctrl+C and Ctrl+D", () => {
    expect(parsePromptKeys("\x1b[A\x1b[B\x1bOA\x1bOB")).toEqual({
      keys: [{ kind: "up" }, { kind: "down" }, { kind: "up" }, { kind: "down" }],
      rest: "",
    });
    expect(parsePromptKeys("ab\x7f\r")).toEqual({
      keys: [{ kind: "char", char: "a" }, { kind: "char", char: "b" }, { kind: "backspace" }, { kind: "enter" }],
      rest: "",
    });
    expect(parsePromptKeys("\x03\x04")).toEqual({
      keys: [{ kind: "cancel" }, { kind: "cancel" }],
      rest: "",
    });
  });

  test("a split escape sequence stays in rest until the next chunk", () => {
    const first = parsePromptKeys("\x1b[");
    expect(first).toEqual({ keys: [], rest: "\x1b[" });
    expect(parsePromptKeys(first.rest + "B")).toEqual({ keys: [{ kind: "down" }], rest: "" });
  });
});

describe("list reducer", () => {
  const base: ListState = { choices: ["acme", "side"], index: 0, status: "active" };

  test("down and up move and wrap, and other keys leave the state alone", () => {
    expect(reduceListKey(base, { kind: "down" })).toEqual({ ...base, index: 1 });
    expect(reduceListKey({ ...base, index: 1 }, { kind: "down" })).toEqual({ ...base, index: 0 });
    expect(reduceListKey(base, { kind: "up" })).toEqual({ ...base, index: 1 });
    expect(reduceListKey(base, { kind: "char", char: "x" })).toEqual(base);
    expect(reduceListKey(base, { kind: "backspace" })).toEqual(base);
  });

  test("enter picks and Ctrl+C or Ctrl+D cancels, and a finished list ignores keys", () => {
    expect(reduceListKey(base, { kind: "enter" })).toEqual({ ...base, status: "picked" });
    expect(reduceListKey(base, { kind: "cancel" })).toEqual({ ...base, status: "cancelled" });
    const picked = reduceListKey(base, { kind: "enter" });
    expect(reduceListKey(picked, { kind: "down" })).toEqual(picked);
    expect(reduceListKey(picked, { kind: "cancel" })).toEqual(picked);
  });
});

describe("text reducer", () => {
  const base: TextState = { value: "", status: "active" };

  test("characters append, backspace removes, enter submits and cancel stops", () => {
    const typed = reduceTextKey(reduceTextKey(base, { kind: "char", char: "y" }), { kind: "char", char: "e" });
    expect(typed).toEqual({ value: "ye", status: "active" });
    expect(reduceTextKey(typed, { kind: "backspace" })).toEqual({ value: "y", status: "active" });
    expect(reduceTextKey(reduceTextKey(base, { kind: "backspace" }), { kind: "backspace" })).toEqual(base);
    expect(reduceTextKey(typed, { kind: "enter" })).toEqual({ value: "ye", status: "submitted" });
    expect(reduceTextKey(typed, { kind: "cancel" })).toEqual({ value: "ye", status: "cancelled" });
  });
});

describe("prompt failures and cancel lines", () => {
  test("teams on a non-interactive run: three aligned rows naming --account, the settings field and SPROUTBOAT_ACCOUNT", () => {
    expect(formatFailure(teamChoiceFailure(["acme", "side"]), { color: false })).toEqual([
      "✗ you are logged in to 2 teams (acme, side)",
      "  choose one in any of these ways:",
      `  ${"--account <team>".padEnd(36)}  pass the team on the command`,
      "  account in sproutboat.settings.jsonc  set the team in the project file",
      `  ${"SPROUTBOAT_ACCOUNT".padEnd(36)}  set the team in the environment`,
    ]);
    expect(TEAM_CANCEL_WAYS).toBe("use --account <team>, account in sproutboat.settings.jsonc or SPROUTBOAT_ACCOUNT");
  });

  test("init without a terminal: rows for --template <name>, --list-templates and --yes", () => {
    expect(formatFailure(initNeedsTemplate(), { color: false })).toEqual([
      "✗ init cannot ask for a template without a terminal",
      "  choose one in any of these ways:",
      "  --template <name>  scaffold with that template",
      "  --list-templates   show the templates",
      `  ${"--yes".padEnd(17)}  take the defaults without asking`,
    ]);
    expect(INIT_CANCEL_WAYS).toBe("use --template <name>, --list-templates or --yes");
  });

  test("ways work in colour too: only the mark is red", () => {
    const lines = formatFailure(teamChoiceFailure(["acme", "side"]), { color: true });
    expect(lines[0]).toBe("\x1b[31m✗\x1b[0m you are logged in to 2 teams (acme, side)");
    expect(lines.slice(1).join("\n")).not.toContain("\x1b[");
  });

  test("a closed input stream cancels with one line, restores the terminal and exits non-zero", async () => {
    const fake = fakeIo();
    const pending = promptList("Which template would you like to use?", ["hello", "api-d1"], {
      ways: INIT_CANCEL_WAYS,
      unavailable: initNeedsTemplate(),
      io: fake.io,
    });
    expect(fake.outputText).toContain("? Which template would you like to use?\n› hello\n  api-d1\n");
    fake.input.emitEnd();
    const caught = await pending.then(
      () => undefined,
      (error) => error,
    );
    expect(caught).toBeInstanceOf(ExitError);
    expect(fake.exitCode).toBe(130);
    expect(fake.errorText).toBe("✗ cancelled: use --template <name>, --list-templates or --yes\n");
    expect(fake.input.rawModes).toEqual([true, false]);
  });

  test("piped prompt with no terminal prints the failure instead of asking", async () => {
    const fake = fakeIo(false);
    const caught = await promptList("Which template would you like to use?", ["hello"], {
      ways: INIT_CANCEL_WAYS,
      unavailable: initNeedsTemplate(),
      io: fake.io,
    }).then(
      () => undefined,
      (error) => error,
    );
    expect(caught).toBeInstanceOf(ExitError);
    expect(fake.exitCode).toBe(1);
    expect(fake.outputText).toBe("");
    expect(fake.errorText).toBe(`${formatFailure(initNeedsTemplate(), { color: false }).join("\n")}\n`);
  });
});

const roots: string[] = [];
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function scratch(): Promise<{ root: string; cwd: string; configDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "sb-prompt-"));
  roots.push(root);
  const cwd = join(root, "work");
  const configDir = join(root, "config");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(configDir, "sproutboat"), { recursive: true });
  return { root, cwd, configDir };
}

async function seedTeams(configDir: string, apiUrl: string): Promise<void> {
  const team = (slug: string, token: string, name: string) => ({
    token,
    id: `org_${slug}`,
    name,
    role: "developer",
    keyId: `key_${slug}7f2a`,
    keyName: `CLI on ${slug}`,
    store: "file",
  });
  await writeFile(
    join(configDir, "sproutboat", "profiles.json"),
    JSON.stringify({
      version: 2,
      activeProfile: "default",
      profiles: {
        default: {
          endpoint: apiUrl,
          kind: "cloud",
          store: "file",
          teams: { acme: team("acme", FAKE_KEY, "Acme Inc"), side: team("side", SIDE_KEY, "Side Project") },
        },
      },
    }),
  );
}

function cliEnv(configDir: string, extra: Record<string, string> = {}) {
  const env = { ...process.env };
  for (const name of [
    "SPROUTBOAT_API_URL",
    "SPROUTBOAT_API_TOKEN",
    "SPROUTBOAT_TOKEN",
    "SPROUTBOAT_PROFILE",
    "SPROUTBOAT_ACCOUNT",
  ])
    delete env[name];
  return {
    ...env,
    SPROUTBOAT_CONFIG_DIR: configDir,
    SPROUTBOAT_NO_UPDATE_CHECK: "1",
    CI: "",
    NO_COLOR: "1",
    ...extra,
  };
}

async function piped(
  cwd: string,
  configDir: string,
  args: string[],
  extra: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd,
    env: cliEnv(configDir, extra),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

type Drive = {
  write(data: string): void;
  waitFor(needle: string): Promise<void>;
};

async function onTerminal(
  cwd: string,
  configDir: string,
  args: string[],
  extra: Record<string, string>,
  drive: (terminal: Drive) => Promise<void>,
): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  let wake: (() => void) | undefined;
  const seen = () => chunks.join("");
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd,
    env: cliEnv(configDir, extra),
    terminal: {
      cols: 120,
      rows: 40,
      data: (_terminal, data) => {
        chunks.push(new TextDecoder().decode(data));
        wake?.();
      },
    },
  });
  const waitFor = async (needle: string): Promise<void> => {
    const deadline = Date.now() + 10000;
    while (!seen().includes(needle)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}`);
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 20);
      });
    }
  };
  await drive({ write: (data) => void child.terminal?.write(data), waitFor });
  const code = await child.exited;
  return { code, out: seen().replaceAll("\r\n", "\n") };
}

describe("prompt prompts on a terminal", () => {
  test("init: arrow keys redraw the list and Enter picks the highlighted template", async () => {
    const { cwd, configDir } = await scratch();
    const templates = listTemplates();
    const first = `${templates[0]!.name}: ${templates[0]!.description}`;
    const second = `${templates[1]!.name}: ${templates[1]!.description}`;
    const run = await onTerminal(cwd, configDir, ["init", "demo", "--no-install", "--no-git"], {}, async (term) => {
      await term.waitFor("Which template would you like to use?");
      term.write("\x1b[B");
      await term.waitFor(`› ${second}`);
      term.write("\x1b[A");
      await term.waitFor(`› ${first}`);
      term.write("\x1b[B");
      await term.waitFor(`› ${second}`);
      term.write("\r");
    });
    expect(run.code).toBe(0);
    expect(run.out).toContain("? Which template would you like to use?\n");
    expect(run.out).toContain(`› ${second}`);
    expect(existsSync(join(cwd, "demo", "wrangler.jsonc"))).toBe(true);
    expect(existsSync(join(cwd, "demo", "package.json"))).toBe(true);
    expect(existsSync(join(cwd, "demo", "src", "index.ts"))).toBe(true);
    expect(existsSync(join(cwd, "demo", "src", "index.js"))).toBe(false);
  });

  test("teams: arrow keys pick the second team, and that team's key makes the call", async () => {
    const cloud = startFakeCloud({
      appExists: true,
      keys: { [SIDE_KEY]: { slug: "side", name: "Side Project" } },
    });
    try {
      const { cwd, configDir } = await scratch();
      await seedTeams(configDir, cloud.url);
      const run = await onTerminal(
        cwd,
        configDir,
        ["delete", "--name", "hello", "--force"],
        { SPROUTBOAT_API_URL: cloud.url },
        async (term) => {
          await term.waitFor("Which team should this deploy go to?");
          term.write("\x1b[B");
          await term.waitFor("› side");
          term.write("\r");
          await term.waitFor("use side as the default team on this machine? [Y/n]");
          term.write("n\r");
        },
      );
      expect(run.code).toBe(0);
      expect(run.out).toContain("? Which team should this deploy go to?\n");
      expect(run.out).toContain("› side");
      expect(run.out).toContain("use side as the default team on this machine? [Y/n]");
      expect(cloud.calls.filter((call) => call.method === "DELETE")).toEqual([
        expect.objectContaining({ path: "/v1/apps/hello", auth: `Bearer ${SIDE_KEY}` }),
      ]);
    } finally {
      cloud.stop();
    }
  });

  test("Ctrl+D at the init prompt prints one cancel line naming the flags and exits non-zero", async () => {
    const { cwd, configDir } = await scratch();
    const run = await onTerminal(cwd, configDir, ["init", "demo", "--no-install", "--no-git"], {}, async (term) => {
      await term.waitFor("Which template would you like to use?");
      term.write("\x04");
    });
    expect(run.code).toBe(130);
    expect(run.out.split("\n").filter((line) => line.includes("cancelled:"))).toEqual([
      "✗ cancelled: use --template <name>, --list-templates or --yes",
    ]);
    expect(run.out).not.toContain("AbortError");
    expect(existsSync(join(cwd, "demo"))).toBe(false);
  });

  test("Ctrl+C at the team prompt prints one cancel line naming the ways and exits non-zero", async () => {
    const cloud = startFakeCloud({ appExists: true });
    try {
      const { cwd, configDir } = await scratch();
      await seedTeams(configDir, cloud.url);
      const run = await onTerminal(
        cwd,
        configDir,
        ["delete", "--name", "hello", "--force"],
        { SPROUTBOAT_API_URL: cloud.url },
        async (term) => {
          await term.waitFor("Which team should this deploy go to?");
          term.write("\x03");
        },
      );
      expect(run.code).toBe(130);
      expect(run.out.split("\n").filter((line) => line.includes("cancelled:"))).toEqual([
        "✗ cancelled: use --account <team>, account in sproutboat.settings.jsonc or SPROUTBOAT_ACCOUNT",
      ]);
      expect(run.out).not.toContain("AbortError");
      expect(cloud.calls.filter((call) => call.method === "DELETE")).toEqual([]);
    } finally {
      cloud.stop();
    }
  });

  test("confirmations show ? question [Y/n] and typing n answers no", async () => {
    const { cwd, configDir } = await scratch();
    const run = await onTerminal(cwd, configDir, ["init", "demo", "--template", "hello"], {}, async (term) => {
      await term.waitFor("Do you want to install dependencies with npm? [Y/n]");
      term.write("n\r");
      await term.waitFor("Do you want to use git for version control? [Y/n]");
      term.write("n\r");
    });
    expect(run.code).toBe(0);
    expect(run.out).toContain("? Do you want to install dependencies with npm? [Y/n]");
    expect(run.out).toContain("? Do you want to use git for version control? [Y/n]");
    expect(run.out).toContain("✓ created          demo");
    expect(existsSync(join(cwd, "demo", "package.json"))).toBe(true);
  });
});

describe("non-interactive failures", () => {
  test("teams: piped delete with two stored teams fails with the three aligned rows and no request", async () => {
    const cloud = startFakeCloud({ appExists: true });
    try {
      const { cwd, configDir } = await scratch();
      await seedTeams(configDir, cloud.url);
      const run = await piped(cwd, configDir, ["delete", "--name", "hello", "--force"], {
        SPROUTBOAT_API_URL: cloud.url,
      });
      expect(run).toEqual({
        code: 1,
        stdout: "",
        stderr: `${formatFailure(teamChoiceFailure(["acme", "side"]), { color: false }).join("\n")}\n`,
      });
      expect(cloud.calls.filter((call) => call.method === "DELETE")).toEqual([]);
    } finally {
      cloud.stop();
    }
  });

  test("init: piped without --template or --yes fails naming --template, --list-templates and --yes and writes nothing", async () => {
    const { cwd, configDir } = await scratch();
    const run = await piped(cwd, configDir, ["init", "demo", "--no-install", "--no-git"]);
    expect(run).toEqual({
      code: 1,
      stdout: "",
      stderr: `${formatFailure(initNeedsTemplate(), { color: false }).join("\n")}\n`,
    });
    expect(existsSync(join(cwd, "demo"))).toBe(false);
  });
});
