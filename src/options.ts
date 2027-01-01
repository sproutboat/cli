/**
 * What each command accepts after the global flags are out, checked once before it runs. A flag a command does not know is
 * an error, never a quiet no-op (`deploy --api-url=<url>` used to be ignored and deployed to the saved endpoint). The table
 * is documentation too: `surface.test.ts` fails when a flag in a command's grammar (surface.ts) is not here.
 */
import { UNSUPPORTED_FLAGS } from "./storage-cli";

export type Options = {
  readonly value?: readonly string[];
  readonly flag?: readonly string[];
  /** Subcommands with options of their own, keyed by their leading words: when the arguments start with one, its entry is
   * what is checked, and the command's own `value`/`flag` are not. */
  readonly sub?: Readonly<Record<string, Options>>;
  /**
   * The command's subcommands parse (and refuse) their own options, so only the plain verbs are checked, where the
   * command itself does it (`storage` in main.ts).
   */
  readonly own?: true;
};

const unsupported = (takesValue: boolean) =>
  [...UNSUPPORTED_FLAGS].filter(([, entry]) => entry.takesValue === takesValue).map(([flag]) => flag);
const STORAGE_UNSUPPORTED_VALUE = unsupported(true);
const STORAGE_UNSUPPORTED_FLAG = unsupported(false);

/**
 * Flags that existed and were removed: the command answers with where the capability went instead of "unknown option".
 * Not listed in the grammar (surface.ts), so `surface.test.ts` still pins the grammar to the table below.
 */
const REMOVED_OPTIONS = new Map([
  [
    "build --with-restore",
    "--with-restore was removed. Offline LTX restore will come back as a `sproutboat restore` command, not as a build flag (docs/native-ltx-restore.md)",
  ],
]);

export const COMMAND_OPTIONS = {
  // As in create-cloudflare: --template picks a starter, --git and --install (and their --no-) decide the two steps
  // after scaffolding, -y takes every default. --list-templates prints the starters and exits.
  init: {
    value: ["--template"],
    flag: [
      "--list-templates",
      "--git",
      "--no-git",
      "--install",
      "--no-install",
      "--yes",
      "-y",
      "--accept-defaults",
      "--verbose",
      "-q",
      "--quiet",
    ],
  },
  check: { flag: ["--allow-legacy-env", "--verbose", "-q", "--quiet"] },
  // The booleans take `--strict-vars=false` as in Wrangler (types-cmd.ts reads the pair); `--no-...` is the short way.
  types: {
    value: ["--env-interface", "--strict-vars", "--include-runtime", "--include-env"],
    flag: ["--check", "--no-strict-vars", "--no-include-runtime", "--no-include-env", "--verbose", "-q", "--quiet"],
  },
  dev: { value: ["--port", "--ip"], flag: ["--no-watch", "--verbose", "-q", "--quiet"] },
  run: { value: ["--binary", "--port", "--data-dir", "--require"], flag: ["--check"] },
  build: {
    value: ["--target", "--out", "--sproutd", "--generation", "--kit", "--arch"],
    flag: ["--standalone", "--release", "--deploy-files", "--emit-only", "--verbose", "-q", "--quiet"],
  },
  toolchain: { flag: ["--json"] },
  deploy: {
    value: [
      "--account",
      "--module",
      "--sproutd",
      "--generation",
      "--secrets-file",
      "--prepare-out",
      "--host",
      "--kit",
      "--build",
      "--probe-path",
    ],
    flag: ["--dry-run", "--no-wait", "--allow-legacy-env", "--force", "--verbose", "-q", "--quiet"],
  },
  versions: {},
  deployments: {
    sub: {
      list: { value: ["--account"], flag: ["--json"] },
      status: { value: ["--account"], flag: ["--json"] },
      tail: { value: ["--account"] },
    },
  },
  rollback: {
    value: ["--host", "--to", "--probe-path"],
    flag: ["--list", "--force", "--no-wait", "--verbose", "-q", "--quiet"],
  },
  tail: {
    value: [
      "--format",
      "--status",
      "--method",
      "--sampling-rate",
      "--search",
      "--outcome",
      "--file",
      "--lines",
      "--name",
      "--account",
    ],
    flag: ["--recent", "--sprout", "--no-follow"],
  },
  delete: { value: ["--name", "--account"], flag: ["--yes", "-y", "--force", "-f"] },
  domains: { value: ["--account"] },
  // `secret` is the same command (surface.ts); `list | put | delete | bulk` share these, `--value` is put's.
  secrets: { value: ["--value", "--account"], flag: ["--no-deploy"] },
  // The storage commands take Wrangler's flags (storage-cli.ts) next to the ones this CLI had. The Wrangler flags it does
  // not honour (UNSUPPORTED_FLAGS) are listed so the command answers with its own reason instead of "unknown option".
  kv: {
    value: [
      "--output",
      "--path",
      "--prefix",
      "--cursor",
      "--limit",
      "--binding",
      "--namespace-id",
      "--new-name",
      ...STORAGE_UNSUPPORTED_VALUE,
    ],
    flag: [
      "--force",
      "-f",
      "--text",
      "--yes",
      "-y",
      "--skip-confirmation",
      "--json",
      "--remote",
      ...STORAGE_UNSUPPORTED_FLAG,
    ],
  },
  d1: {
    value: [...STORAGE_UNSUPPORTED_VALUE],
    flag: ["--json", "-y", "--skip-confirmation", ...STORAGE_UNSUPPORTED_FLAG],
    sub: {
      execute: {
        value: ["--command", "--file", "--persist-to", "--account"],
        flag: ["--json", "--local", "--remote", "--yes", "-y"],
      },
      export: {
        value: ["--output", "--table", "--persist-to"],
        flag: ["--json", "--local", "--remote", "--no-schema", "--no-data"],
      },
      "migrations create": {},
      "migrations list": {
        value: ["--persist-to", "--account", "--host", "--sproutd-state"],
        flag: ["--local", "--remote", "--verbose", "-q", "--quiet"],
      },
      "migrations apply": {
        value: ["--persist-to", "--account", "--host", "--sproutd-state"],
        flag: ["--local", "--remote", "--yes", "--verbose", "-q", "--quiet"],
      },
    },
  },
  // The Wrangler flags that are not supported yet (--jurisdiction, -J, --storage-class, -s) are listed so the command
  // answers with its own reason instead of "unknown option"; --local, --remote and --persist-to choose the store.
  r2: {
    value: [...STORAGE_UNSUPPORTED_VALUE],
    flag: ["--json", "-y", "--skip-confirmation", ...STORAGE_UNSUPPORTED_FLAG],
    sub: {
      "object get": {
        value: ["--file", "-f", "--account", "--jurisdiction", "-J", "--storage-class", "-s", "--persist-to"],
        flag: ["--pipe", "-p", "--remote", "--local"],
      },
      "object put": {
        value: [
          "--file",
          "-f",
          "--content-type",
          "--ct",
          "--content-disposition",
          "--cd",
          "--content-encoding",
          "--ce",
          "--content-language",
          "--cl",
          "--cache-control",
          "--cc",
          "--expires",
          "--account",
          "--jurisdiction",
          "-J",
          "--storage-class",
          "-s",
          "--persist-to",
        ],
        flag: ["--pipe", "-p", "--remote", "--local", "--force", "-y"],
      },
      "object delete": {
        value: ["--account", "--jurisdiction", "-J", "--storage-class", "-s", "--persist-to"],
        flag: ["--remote", "--local"],
      },
    },
  },
  queues: {
    value: [...STORAGE_UNSUPPORTED_VALUE],
    flag: ["--json", "-y", "--skip-confirmation", ...STORAGE_UNSUPPORTED_FLAG],
  },
  login: { value: ["--token", "--account"], flag: ["--insecure-storage"] },
  logout: { value: ["--account"] },
  whoami: { value: ["--account"] },
  profile: {},
  complete: {},
} as const satisfies Record<string, Options>;

export const ENDPOINT_COMMANDS: ReadonlySet<string> = new Set([
  "deploy",
  "versions",
  "deployments",
  "rollback",
  "tail",
  "delete",
  "domains",
  "secrets",
  "kv",
  "d1",
  "r2",
  "queues",
  "login",
  "logout",
  "whoami",
]);

/** Commands whose positionals are never URL-valued (`kv key put <key> <value>` may take one, so `kv` is not here). */
const URL_REFUSED = new Set(Object.keys(COMMAND_OPTIONS).filter((name) => name !== "kv"));

const URL_WITH_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** `flag` is the unknown flag the error is about, when it is one. */
export type OptionsCheck = { args: string[] } | { error: string; flag?: string };

const flagsOf = (spec: Options) => [...(spec.value ?? []), ...(spec.flag ?? [])];

function subOptions(spec: Options, args: readonly string[]): Options | undefined {
  if (!spec.sub) return undefined;
  const named = [args.slice(0, 2).join(" "), args.slice(0, 1).join(" ")];
  for (const key of named) if (Object.hasOwn(spec.sub, key)) return spec.sub[key];
  return undefined;
}

export function allFlags(spec: Options): string[] {
  return [...new Set([...flagsOf(spec), ...Object.values(spec.sub ?? {}).flatMap(flagsOf)])];
}

function suggest(name: string, known: readonly string[]): string | undefined {
  const distance = (a: string, b: string) => {
    const row = Array.from({ length: b.length + 1 }, (_, at) => at);
    for (let i = 1; i <= a.length; i += 1) {
      let diagonal = row[0]!;
      row[0] = i;
      for (let j = 1; j <= b.length; j += 1) {
        const above = row[j]!;
        row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
        diagonal = above;
      }
    }
    return row[b.length]!;
  };
  const best = known
    .map((candidate) => ({ candidate, away: distance(name, candidate) }))
    .sort((left, right) => left.away - right.away)[0];
  return best && best.away <= 2 ? best.candidate : undefined;
}

/** `args` with `--flag=value` split in two, or the first problem. A command that is not in the table is not checked. */
export function checkOptions(command: string, args: readonly string[]): OptionsCheck {
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) return { args: [...args] };
  // SAFETY: `command` is a key of the table, checked above.
  const top: Options = COMMAND_OPTIONS[command as keyof typeof COMMAND_OPTIONS];
  if (top.own) return { args: [...args] };
  const spec = subOptions(top, args) ?? top;
  const values = new Set(spec.value);
  const flags = new Set(spec.flag);
  const out: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--") {
      out.push(...args.slice(at));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      if (URL_REFUSED.has(command) && URL_WITH_SCHEME.test(arg))
        return {
          error: `"${arg}" looks like a URL, not a project directory or a name. To pick the control plane use --api-url <url>, --profile <name> or SPROUTBOAT_API_URL`,
        };
      out.push(arg);
      continue;
    }
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    if (values.has(name)) {
      out.push(name);
      if (equals > 0) out.push(arg.slice(equals + 1));
      else if (at + 1 < args.length) out.push(args[(at += 1)]!);
      continue;
    }
    if (flags.has(name)) {
      if (equals > 0) return { error: `${name} takes no value` };
      out.push(name);
      continue;
    }
    const removed = REMOVED_OPTIONS.get(`${command} ${name}`);
    if (removed) return { error: removed };
    const near = suggest(name, flagsOf(spec));
    return {
      flag: name,
      error: `unknown option ${name}${near ? ` (did you mean ${near}?)` : ""}${
        flagsOf(spec).length === 0 ? `; \`${command}\` takes no options` : ""
      }`,
    };
  }
  return { args: out };
}
