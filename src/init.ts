/**
 * `sproutboat init`: scaffold a project, in the shape of `npm create cloudflare` (C3). Interactive in a terminal, silent
 * everywhere else, where nothing runs that a flag did not ask for. Everything outside the filesystem goes through
 * `InitIo`, so tests drive the whole flow without a terminal.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { withoutCredentials } from "./child-env";
import { CURRENT_COMPAT_DATE, parseWranglerConfig } from "./wrangler-config";
import {
  detectPackageManager,
  installCommand,
  planPackageJson,
  runScriptCommand,
  type PackagePlan,
} from "./init-package";
import {
  DEFAULT_TEMPLATE,
  firstRunScript,
  isTemplate,
  listTemplates,
  templateFiles,
  type TemplateFile,
} from "./templates";
import { amber, colorEnabled, dim } from "./style";
import { writeErr } from "./output";
import { INIT_CANCEL_WAYS, initNeedsTemplate, type Failure } from "./failure";
import { promptConfirm, promptList, promptText } from "./prompt";
import { formatStep, type Mark } from "./host-output";
import { createCommandOutput, type CommandOutput } from "./command-output";
import { parseTypesArgs, planTypes } from "./types-cmd";

const stepLine = (mark: Mark, step: string, value?: string): string =>
  formatStep({ mark, step, value }, { verbosity: "normal", color: colorEnabled });

function initStep(io: InitIo, mark: Mark, step: string, value?: string, options?: { final?: boolean }): void {
  if (io.output) io.output.step(mark, step, value, options);
  else io.log(stepLine(mark, step, value));
}

function initNote(io: InitIo, line: string): void {
  if (io.output) io.output.note(line);
  else io.log(dim(line));
}

function initWarn(io: InitIo, message: string): void {
  if (io.output) io.output.warn(message);
  else io.warn(message);
}

export type InitOptions = {
  name?: string;
  template?: string;
  git?: boolean;
  install?: boolean;
  yes: boolean;
  list: boolean;
};

export type Choice = { value: string; label: string };

export type InitIo = {
  cwd: string;
  cliVersion: string;
  interactive: boolean;
  log(line: string): void;
  warn(line: string): void;
  /** Status-line output when run by the CLI; direct callers without it use `log` and `warn`. */
  output?: CommandOutput;
  ask(question: string, fallback: string, ways?: string): Promise<string>;
  choose(question: string, choices: readonly Choice[], fallback: string, ways?: string): Promise<string>;
  confirm(question: string, fallback: boolean, ways?: string): Promise<boolean>;
  run(command: string, args: readonly string[], cwd: string): Promise<number>;
  capture(command: string, args: readonly string[], cwd: string): Promise<{ code: number; stdout: string }>;
  close?(): void;
};

export class InitError extends Error {
  constructor(
    message: string,
    readonly next?: string,
    readonly failure?: Failure,
  ) {
    super(message);
  }
}

const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])?$/;
const NAME_ERROR = "project name must be a lowercase slug of 3 to 32 characters";

export function parseInitArgs(args: readonly string[]): InitOptions | { error: string } {
  const options: InitOptions = { yes: false, list: false };
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--template") {
      const value = args[(at += 1)];
      if (value === undefined || value.startsWith("-")) return { error: "--template needs a template name" };
      options.template = value;
    } else if (arg === "--git") options.git = true;
    else if (arg === "--no-git") options.git = false;
    else if (arg === "--install") options.install = true;
    else if (arg === "--no-install") options.install = false;
    else if (arg === "-y" || arg === "--yes" || arg === "--accept-defaults") options.yes = true;
    else if (arg === "--list-templates") options.list = true;
    else if (arg.startsWith("-")) return { error: `unknown option ${arg}` };
    else if (options.name === undefined) options.name = arg;
    else return { error: `unexpected argument "${arg}": init takes one project name` };
  }
  return options;
}

export function templateListing(): string {
  const width = Math.max(...listTemplates().map((template) => template.name.length));
  return listTemplates()
    .map(({ name, description }) => `  ${name.padEnd(width)}  ${description}`)
    .join("\n");
}

const helloConfig = (name: string) => `{
  "name": "${name}",
  "main": "src/index.js",
  "compatibility_date": "${CURRENT_COMPAT_DATE}"
}
`;
const helloHandler = `export default {
  fetch(request, env, ctx) {
    return new Response("hello from Sproutboat");
  }
};
`;
// .sproutboat/ holds build output and `dev`'s local broker state (SQLite files), which do not belong in version control.
// .dev.vars carries secret values for `sproutboat dev`, as Wrangler's file of the same name does.
const gitignore = `.sproutboat/
.dev.vars
node_modules/
`;

export async function runInit(options: InitOptions, io: InitIo): Promise<void> {
  try {
    await scaffold(options, io);
  } finally {
    io.close?.();
  }
}

async function scaffold(options: InitOptions, io: InitIo): Promise<void> {
  if (options.list) {
    io.log(`Templates (sproutboat init --template <name>):\n${templateListing()}`);
    return;
  }
  const asking = io.interactive && !options.yes;

  let template = options.template;
  if (template !== undefined && !isTemplate(template))
    throw new InitError(`unknown template "${template}"`, "sproutboat init --list-templates");
  if (template === undefined) {
    if (asking)
      template = await io.choose(
        "Which template would you like to use?",
        listTemplates().map(({ name, description }) => ({ value: name, label: `${name}: ${description}` })),
        DEFAULT_TEMPLATE,
        INIT_CANCEL_WAYS,
      );
    else if (options.yes) template = DEFAULT_TEMPLATE;
    else throw new InitError("init cannot ask for a template without a terminal", undefined, initNeedsTemplate());
  }

  const fallbackName = template === DEFAULT_TEMPLATE ? "hello" : template;
  const given =
    options.name ??
    (asking
      ? await io.ask(
          "In which directory do you want to create your application?",
          fallbackName,
          "pass a project name or --yes",
        )
      : fallbackName);
  // C3 takes a directory and names the app after it; so does this: `init apps/blog` makes ./apps/blog named "blog".
  const directory = resolve(io.cwd, given);
  const name = basename(directory);
  if (!NAME_PATTERN.test(name)) throw new InitError(NAME_ERROR);
  const shown = basename(directory);
  io.output?.info("template", template);
  io.output?.info("project", directory);

  const hello = template === DEFAULT_TEMPLATE;
  const files: TemplateFile[] = hello
    ? [
        { path: "wrangler.jsonc", content: helloConfig(name) },
        { path: "src/index.js", content: helloHandler },
      ]
    : // An existing .gitignore is not a sign this is not a fresh project (the name can collide with an unrelated
      // directory): keep it rather than fail or clobber it.
      templateFiles(template, name, io.cliVersion).filter(
        (file) => file.path !== ".gitignore" || !existsSync(join(directory, ".gitignore")),
      );

  // Check every target before writing any: `name` can collide with an unrelated existing directory, and a write
  // failing partway through would leave a half-scaffolded project behind.
  for (const file of files)
    if (existsSync(join(directory, file.path)))
      throw new InitError(`${shown} already contains ${file.path}`, "sproutboat init <another-name>");

  // The hello starter merges into an existing package.json (and keeps an existing .gitignore); plan that before
  // writing anything, so an unreadable one stops init instead of half-scaffolding.
  const packagePath = join(directory, "package.json");
  let packagePlan: PackagePlan | undefined;
  if (hello) {
    const existing = existsSync(packagePath) ? await readFile(packagePath, "utf8") : undefined;
    try {
      packagePlan = planPackageJson(name, existing, io.cliVersion);
    } catch (cause) {
      throw new InitError(`${shown}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  for (const file of files) {
    const path = join(directory, file.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.content, { flag: "wx" });
    initStep(io, "ok", "created", `${shown}/${file.path}`);
  }
  if (packagePlan) {
    if (!existsSync(join(directory, ".gitignore"))) {
      await writeFile(join(directory, ".gitignore"), gitignore, { flag: "wx" });
      initStep(io, "ok", "created", `${shown}/.gitignore`);
    }
    if (packagePlan.created || packagePlan.addedDependency || packagePlan.addedScripts.length > 0) {
      await writeFile(packagePath, packagePlan.text);
      initStep(io, "ok", packagePlan.created ? "created" : "updated", `${shown}/package.json`);
    }
    for (const script of packagePlan.skippedScripts)
      initWarn(
        io,
        `package.json already has a "${script}" script; left it as is (sproutboat's would be "sproutboat ${script}")`,
      );
  }

  // A TypeScript template ships without worker-configuration.d.ts: it is written here, for this project's name.
  if (existsSync(join(directory, "tsconfig.json"))) {
    const config = parseWranglerConfig(await readFile(join(directory, "wrangler.jsonc"), "utf8"), "wrangler-jsonc");
    const args = parseTypesArgs([]);
    if (!config.ok || "error" in args) throw new InitError(`could not write worker-configuration.d.ts for ${shown}`);
    const plan = await planTypes(args, config.value, directory, directory);
    await writeFile(plan.path, plan.text);
    initStep(io, "ok", "created", `${shown}/${basename(plan.path)}`);
  }

  const manager = detectPackageManager(directory);
  const install =
    options.install ??
    (options.yes
      ? true
      : asking
        ? await io.confirm(
            `Do you want to install dependencies with ${manager}?`,
            true,
            "--install, --no-install or --yes",
          )
        : false);
  const git =
    options.git ??
    (options.yes
      ? true
      : asking
        ? await io.confirm("Do you want to use git for version control?", true, "--git, --no-git or --yes")
        : false);

  let installed = false;
  if (install) {
    initStep(io, "wait", "installing", `dependencies with ${manager}`);
    installed = (await io.run(manager, ["install"], directory)) === 0;
    if (installed) initStep(io, "ok", "installed", `dependencies with ${manager}`);
    else initWarn(io, `${installCommand(manager)} failed; run it yourself in ${shown}`);
  }
  if (git) await initGit(directory, shown, io);

  const setup = firstRunScript(template);
  const steps = [
    `cd ${shown}`,
    ...(installed ? [] : [installCommand(manager)]),
    ...(setup ? [runScriptCommand(manager, setup)] : []),
    runScriptCommand(manager, "dev"),
  ];
  initStep(io, "ok", "created", shown, { final: true });
  initNote(io, `  next: ${steps.join(" && ")}`);
}

async function initGit(directory: string, shown: string, io: InitIo): Promise<void> {
  if ((await io.capture("git", ["--version"], directory)).code !== 0) {
    initWarn(io, "git is not installed; skipped git init");
    return;
  }
  // A project made inside someone's repository belongs to that repository: do not nest a second one in it.
  const inside = await io.capture("git", ["rev-parse", "--is-inside-work-tree"], directory);
  if (inside.code === 0 && inside.stdout.trim() === "true") {
    initStep(io, "ok", "git", `${shown} is already inside a git repository; not creating another`);
    return;
  }
  if ((await io.capture("git", ["init", "--quiet"], directory)).code !== 0) {
    initWarn(io, "git init failed");
    return;
  }
  await io.capture("git", ["add", "-A"], directory);
  const commit = await io.capture("git", ["commit", "--quiet", "-m", "Initial commit (by sproutboat init)"], directory);
  initStep(
    io,
    "ok",
    "git",
    commit.code === 0
      ? `initialized ${shown} with a first commit`
      : `initialized ${shown}; the first commit failed (is user.name set?)`,
  );
}

export function terminalInitIo(
  cliVersion: string,
  output: CommandOutput = createCommandOutput(
    { verbosity: "normal", color: colorEnabled },
    { out: (line) => void process.stdout.write(`${line}\n`), err: writeErr },
  ),
): InitIo {
  const unavailable: Failure = {
    what: "init cannot ask without a terminal",
    ways: [{ way: "--yes", what: "take the defaults without asking" }],
  };
  const spawn = (command: string, args: readonly string[], cwd: string) => {
    try {
      return Bun.spawnSync([command, ...args], {
        cwd,
        env: withoutCredentials(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch {
      return undefined;
    }
  };
  return {
    cwd: process.cwd(),
    cliVersion,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    log: (line) => console.log(line),
    warn: (line) => writeErr(`${amber("!")} ${line}`),
    output,
    ask: async (text, fallback, ways = "pass a project name or --yes") =>
      promptText(text, fallback, { ways, unavailable }),
    choose: async (text, choices, fallback, ways = INIT_CANCEL_WAYS) => {
      const initial = Math.max(
        choices.findIndex((choice) => choice.value === fallback),
        0,
      );
      const picked = await promptList(
        text,
        choices.map((choice) => choice.label),
        {
          initial,
          ways,
          unavailable: initNeedsTemplate(),
        },
      );
      return choices[picked]?.value ?? fallback;
    },
    confirm: async (text, fallback, ways = "--yes") => promptConfirm(text, fallback, { ways, unavailable }),
    run: async (command, args, cwd) => {
      try {
        // The package manager runs the dependencies' install scripts: none of them gets the Sproutboat key.
        const child = Bun.spawn([command, ...args], {
          cwd,
          env: withoutCredentials(),
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        });
        return await child.exited;
      } catch {
        return 127;
      }
    },
    capture: async (command, args, cwd) => {
      const result = spawn(command, args, cwd);
      return { code: result?.exitCode ?? 127, stdout: result?.stdout.toString() ?? "" };
    },
  };
}
