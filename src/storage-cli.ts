/**
 * The grammar of `kv`, `d1`, `r2` and `queues`, as pure functions: Wrangler 4's spellings are primary, the older ones
 * (`kv create`, `kv key put <namespace> <key>`, `r2 create`) hidden aliases. `cloudUnavailable` is what a Cloud answers instead.
 */

import { unknownArguments } from "./wrangler-output";

export type StorageName = "kv" | "d1" | "r2" | "queues";
export type ResourceVerb = "list" | "create" | "info" | "rename" | "delete";

export const RESOURCE_VERBS: readonly ResourceVerb[] = ["list", "create", "info", "rename", "delete"];

export class StorageUsageError extends Error {
  constructor(
    message: string,
    readonly usage: string,
    /** Wrangler exits 1 for a bad argument; the resource verbs keep this CLI's 2. */
    readonly exitCode = 2,
  ) {
    super(message);
  }
}

/** Where a key command or a namespace verb finds its namespace: by the name it was created with, by its id, or by a
 * `kv_namespaces` binding of the project in the current directory (Wrangler's `--binding`). */
export type Selector = { by: "name"; name: string } | { by: "id"; id: string } | { by: "binding"; binding: string };

export type KvContents =
  | ({ area: "key"; verb: "list" | "get" | "put" | "delete" } & KvCall)
  | ({ area: "bulk"; verb: "get" | "put" | "delete" } & KvCall)
  | ({ area: "export"; verb: "export" } & KvCall);

/** What every kv contents command carries. Like Wrangler 4 a command acts on local dev storage unless `--remote`;
 * `kv export` has no local form, so it is always remote. */
type KvCall = {
  kind: "kv-contents";
  selector: Selector;
  args: string[];
  /** `--remote`: the deployed store. Without it the files `sproutboat dev` uses. */
  remote: boolean;
  /** `--persist-to <dir>`: where the local state is, in place of .sproutboat/dev. Never with `--remote`. */
  persistTo?: string;
};

export type Resource = {
  kind: "resource";
  product: StorageName;
  verb: ResourceVerb;
  /** `true` when the command was typed in the spelling this CLI had before Wrangler's. */
  alias: boolean;
  /** The resource named on the command line (or by `--binding`'s namesake); absent when `selector` carries an id. */
  name?: string;
  newName?: string;
  selector?: Selector;
  json: boolean;
};

/** `d1 execute | migrations` and `r2 object` have the same words as before and go to their own handlers. */
export type Passthrough = { kind: "passthrough"; handler: "d1-contents" | "r2-object" };

export type Route = Resource | KvContents | Passthrough;

/** The primary (Wrangler) spelling of each product's resource verbs, as the help prints them. */
export const PRIMARY_VERBS = {
  kv: { noun: "namespace", verbs: ["create", "list", "delete", "rename"] },
  d1: { noun: undefined, verbs: ["create", "list", "info", "delete"] },
  r2: { noun: "bucket", verbs: ["create", "list", "info", "delete"] },
  queues: { noun: undefined, verbs: ["create", "list", "info", "delete"] },
} as const satisfies Record<StorageName, { noun: string | undefined; verbs: readonly ResourceVerb[] }>;

const NOUN_OF = {
  kv: "KV namespace",
  d1: "D1 database",
  r2: "R2 bucket",
  queues: "queue",
} satisfies Record<StorageName, string>;

const isResourceVerb = (word: string | undefined): word is ResourceVerb =>
  word !== undefined && RESOURCE_VERBS.some((verb) => verb === word);

/** The spelling a user types for a verb, for a message (`kv namespace create`, `d1 list`). */
export function spell(product: StorageName, verb: string): string {
  const noun = PRIMARY_VERBS[product].noun;
  return noun ? `${product} ${noun} ${verb}` : `${product} ${verb}`;
}

// Value-taking flags of the resource verbs: the ones this CLI honours, and Wrangler's that it does not (refused with a
// reason rather than "unknown option"; `options.ts` lists the same names so their values are not read as positionals).
const REASON = {
  local:
    "it names the deployed resource itself; `sproutboat dev` creates its local ones from the bindings in the config",
  preview: "Sproutboat has no preview namespaces",
  placement: "Sproutboat places storage itself",
  expiry: "a TTL belongs to a key: set it with `kv key put --ttl`",
  metadata: "metadata belongs to a key: set it with `kv key put --metadata`",
  config:
    "this command does not edit the config; declare the binding in the config and `sproutboat deploy` sets the storage up",
  persist: "this command has no local store to point at",
  queue: "queue settings come from the config's `queues` entry",
  page: "listings are not paged",
} as const;

export const UNSUPPORTED_FLAGS = new Map<string, { reason: string; takesValue: boolean }>(
  Object.entries({
    "--local": { reason: REASON.local, takesValue: false },
    "--preview": { reason: REASON.preview, takesValue: false },
    "--use-remote": { reason: REASON.config, takesValue: false },
    "--update-config": { reason: REASON.config, takesValue: false },
    "--jurisdiction": { reason: REASON.placement, takesValue: true },
    "-J": { reason: REASON.placement, takesValue: true },
    "--location": { reason: REASON.placement, takesValue: true },
    "--storage-class": { reason: REASON.placement, takesValue: true },
    "-s": { reason: REASON.placement, takesValue: true },
    "--experimental-mode": { reason: REASON.placement, takesValue: true },
    "--x-mode": { reason: REASON.placement, takesValue: true },
    "--ttl": { reason: REASON.expiry, takesValue: true },
    "--expiration": { reason: REASON.expiry, takesValue: true },
    "--metadata": { reason: REASON.metadata, takesValue: true },
    "--persist-to": { reason: REASON.persist, takesValue: true },
    "--delivery-delay-secs": { reason: REASON.queue, takesValue: true },
    "--message-retention-period-secs": { reason: REASON.queue, takesValue: true },
    "--page": { reason: REASON.page, takesValue: true },
  }),
);

function refuseUnsupported(
  args: readonly string[],
  what: string,
  usage: string,
  honoured: readonly string[] = [],
  exitCode = 2,
): void {
  for (const arg of args) {
    const name = arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (honoured.includes(name)) continue;
    const entry = UNSUPPORTED_FLAGS.get(name);
    if (entry) throw new StorageUsageError(`${what}: ${name} is not supported: ${entry.reason}`, usage, exitCode);
  }
}

/** Pulls `--flag value` out of `args` (the flag and its value, wherever they sit). */
function take(args: string[], flag: string): string | undefined {
  const inline = args.findIndex((arg) => arg.startsWith(`${flag}=`));
  if (inline >= 0) return args.splice(inline, 1)[0]!.slice(flag.length + 1);
  const at = args.indexOf(flag);
  if (at < 0) return undefined;
  const value = args[at + 1];
  args.splice(at, value === undefined ? 1 : 2);
  return value;
}

function takeFlag(args: string[], ...flags: string[]): boolean {
  let found = false;
  for (const flag of flags)
    for (let at = args.indexOf(flag); at >= 0; at = args.indexOf(flag)) {
      args.splice(at, 1);
      found = true;
    }
  return found;
}

const RESOURCE_USAGE = (product: StorageName, verb: ResourceVerb): string => {
  const base = spell(product, verb);
  switch (verb) {
    case "list":
      return `${base} [--json]`;
    case "create":
      return `${base} <name>`;
    case "info":
      return `${base} <name> [--json]`;
    case "delete":
      return product === "kv"
        ? `${base} (<name> | --namespace-id <id> | --binding <BINDING>) [-y]`
        : `${base} <name> [-y]`;
    case "rename":
      return product === "kv"
        ? `${base} (<name> | --namespace-id <id>) --new-name <new-name>`
        : `${base} <name> <new-name>`;
  }
};

function parseResource(product: StorageName, verb: ResourceVerb, rest: readonly string[], alias: boolean): Resource {
  const usage = RESOURCE_USAGE(product, verb);
  const what = spell(product, verb);
  const args = [...rest];
  refuseUnsupported(args, what, usage);
  const json = takeFlag(args, "--json");
  takeFlag(args, "-y", "--skip-confirmation", "--yes");
  const id = product === "kv" ? take(args, "--namespace-id") : undefined;
  const binding = product === "kv" ? take(args, "--binding") : undefined;
  const flagNew = verb === "rename" ? take(args, "--new-name") : undefined;
  const stray = args.find((arg) => arg.startsWith("-") && arg !== "-");
  if (stray) throw new StorageUsageError(`${what}: unknown option ${stray.split("=")[0]}`, usage);
  if (id !== undefined && binding !== undefined)
    throw new StorageUsageError(`${what}: use --namespace-id or --binding, not both`, usage);
  if (verb === "list") {
    if (args.length > 0 || id !== undefined || binding !== undefined)
      throw new StorageUsageError(`${what}: unexpected argument "${args[0] ?? id ?? binding}"`, usage);
    return { kind: "resource", product, verb, alias, json };
  }
  if (verb === "create" && (id !== undefined || binding !== undefined))
    throw new StorageUsageError(
      `${what}: ${id !== undefined ? "--namespace-id" : "--binding"} is not supported`,
      usage,
    );
  const selector: Selector | undefined =
    id !== undefined ? { by: "id", id } : binding !== undefined ? { by: "binding", binding } : undefined;
  const name = args.shift();
  const newName = verb === "rename" ? (flagNew ?? args.shift()) : undefined;
  if (args.length > 0) throw new StorageUsageError(`${what}: unexpected argument "${args[0]}"`, usage);
  if (name === undefined && selector === undefined) throw new StorageUsageError(`${what}: missing <name>`, usage);
  if (name !== undefined && selector !== undefined)
    throw new StorageUsageError(`${what}: name the ${NOUN_OF[product]} once, as <name> or by flag`, usage);
  if (verb === "rename" && newName === undefined) throw new StorageUsageError(`${what}: missing <new-name>`, usage);
  return { kind: "resource", product, verb, alias, name, newName, selector, json };
}

const where = "[--local | --remote] [--persist-to <dir>]";
const SELECT = "(--binding <BINDING> | --namespace-id <id>)";
const KEY_USAGE = {
  list: `kv key list ${SELECT} [--prefix <p>] ${where}`,
  get: `kv key get <key> ${SELECT} [--text] ${where}`,
  put: `kv key put <key> [value] ${SELECT} [--path <file>] [--ttl <seconds>] [--expiration <timestamp>] [--metadata <json>] ${where}`,
  delete: `kv key delete <key> ${SELECT} ${where}`,
} as const;
const BULK_USAGE = {
  get: `kv bulk get <file> ${SELECT} ${where}`,
  put: `kv bulk put <file> ${SELECT} ${where}`,
  delete: `kv bulk delete <file> ${SELECT} [-f, --force] ${where}`,
} as const;
const EXPORT_USAGE =
  "kv export (<namespace> | --binding <BINDING> | --namespace-id <id>) --output <file> [--prefix <p>] [--force]";

/** The flags each contents command takes, as Wrangler 4.170.0 lists them: any other is "Unknown argument". */
const KV_VALUE_FLAGS = new Map<string, readonly string[]>(
  Object.entries({
    "key list": ["--prefix"],
    "key put": ["--path", "--ttl", "--expiration", "--metadata"],
    export: ["--output", "--prefix"],
  }),
);
const KV_BOOLEAN_FLAGS = new Map<string, readonly string[]>(
  Object.entries({
    "key get": ["--text"],
    "bulk delete": ["-f", "--force", "-y", "--yes", "--skip-confirmation"],
    export: ["--force"],
  }),
);
/** Every value-taking flag of a contents command, so the value is not read as the namespace or the key. */
const CONTENTS_VALUE_FLAGS = ["--output", "--path", "--prefix", "--ttl", "--expiration", "--metadata"] as const;

function parseKvContents(area: string | undefined, rest: readonly string[]): KvContents {
  if (area !== "key" && area !== "bulk" && area !== "export")
    throw new StorageUsageError("kv: unknown contents command", "kv <key | bulk | export> ...");
  const args = [...rest];
  const verb: string | undefined = area === "export" ? "export" : args.shift();
  const usageTable: Record<string, string> =
    area === "key" ? KEY_USAGE : area === "bulk" ? BULK_USAGE : { export: EXPORT_USAGE };
  const usage = usageTable[verb ?? ""];
  if (area !== "export" && (!verb || usage === undefined))
    throw new StorageUsageError(
      `kv ${area}: ${verb ? `unknown operation "${verb}"` : "missing operation"}`,
      area === "key" ? "kv key <list | get | put | delete> ..." : "kv bulk <get | put | delete> ...",
    );
  const what = `kv ${area}${area === "export" ? "" : ` ${verb}`}`;
  const bad = (message: string): never => {
    throw new StorageUsageError(message, usage!, area === "export" ? 2 : 1);
  };
  // `kv export` only reads a deployed namespace: --local and --persist-to are refused there with the reason.
  refuseUnsupported(
    args,
    what,
    usage!,
    // A flag the command lacks is then "Unknown argument", not a reason about TTLs.
    area === "export" ? [] : ["--local", "--persist-to", "--ttl", "--expiration", "--metadata"],
    area === "export" ? 2 : 1,
  );
  if (area !== "export") refuseUnknownFlags(args, what, bad);
  const remote = takeFlag(args, "--remote") || area === "export";
  const local = takeFlag(args, "--local");
  const persistTo = take(args, "--persist-to");
  if (local && remote && area !== "export") bad("Arguments remote and local are mutually exclusive");
  if (persistTo !== undefined && remote) bad(`${what}: --persist-to is for local storage; drop --remote`);
  const id = take(args, "--namespace-id");
  const binding = take(args, "--binding");
  if (id !== undefined && binding !== undefined) bad(`${what}: use --namespace-id or --binding, not both`);
  // Without --binding or --namespace-id the namespace is the first positional, as this CLI has always taken it.
  let selector: Selector | undefined =
    id !== undefined ? { by: "id", id } : binding !== undefined ? { by: "binding", binding } : undefined;
  if (selector === undefined) {
    const at = positionalIndexes(args)[0];
    if (at !== undefined) selector = { by: "name", name: args.splice(at, 1)[0]! };
  }
  if (selector === undefined)
    bad("Missing required option: exactly one of --binding and --namespace-id must be provided");
  // A bulk delete is confirmed with Wrangler's -f or --force; -y, --yes and --skip-confirmation are kept as aliases.
  if (area === "bulk" && takeFlag(args, "-y", "--yes", "--skip-confirmation", "-f", "--force")) args.push("--yes");
  const positionals = positionalIndexes(args).length;
  if (positionals === 0 && (area === "bulk" || (area === "key" && verb !== "list")))
    bad("Not enough non-option arguments: got 0, need at least 1");
  if (what === "kv key put") {
    const hasPath = args.includes("--path") || args.some((arg) => arg.startsWith("--path="));
    if (positionals > 1 && hasPath)
      bad("Conflicting options: <value> and --path cannot be used together. Please provide only one.");
    if (positionals < 2 && !hasPath) bad("Missing required option: exactly one of <value> and --path must be provided");
  }
  const call = { kind: "kv-contents" as const, selector: selector!, args: [verb!, ...args], remote, persistTo };
  // SAFETY: area and verb were validated against the usage tables above.
  return { ...call, area, verb } as KvContents;
}

/** Wrangler's yargs says `Unknown argument: limit` (or `Unknown arguments: limit, cursor`) for a flag the command lacks. */
function refuseUnknownFlags(args: readonly string[], what: string, bad: (message: string) => never): void {
  const key = what.replace(/^kv /, "");
  const values = new Set([...(KV_VALUE_FLAGS.get(key) ?? []), "--binding", "--namespace-id", "--persist-to"]);
  const known = new Set([...values, ...(KV_BOOLEAN_FLAGS.get(key) ?? []), "--local", "--remote"]);
  const unknown: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") continue;
    const name = arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (!known.has(name)) unknown.push(name);
    else if (values.has(name) && name === arg) at += 1;
  }
  if (unknown.length > 0) bad(unknownArguments(unknown));
}

/** Indexes of the arguments that are neither a flag nor a flag's value. */
export function positionalIndexes(args: readonly string[]): number[] {
  const values = new Set<string>(CONTENTS_VALUE_FLAGS);
  const found: number[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--") {
      for (let rest = at + 1; rest < args.length; rest += 1) found.push(rest);
      break;
    }
    if (values.has(arg)) at += 1;
    else if (!arg.startsWith("-") || arg === "-") found.push(at);
  }
  return found;
}

/** What to run for `<product> <args>`. Throws StorageUsageError for a word or flag that is not part of the grammar. */
export function routeStorage(product: StorageName, args: readonly string[]): Route {
  const first = args[0];
  if (product === "d1" && (first === "execute" || first === "migrations"))
    return { kind: "passthrough", handler: "d1-contents" };
  if (product === "r2" && first === "object") return { kind: "passthrough", handler: "r2-object" };
  if (product === "kv" && (first === "key" || first === "bulk" || first === "export"))
    return parseKvContents(first, args.slice(1));

  const noun = PRIMARY_VERBS[product].noun;
  if (noun && first === noun) {
    const verb = args[1];
    // `r2 bucket rename` and `kv namespace info` are the CLI's own extras: they work and stay out of the help.
    if (!isResourceVerb(verb))
      throw new StorageUsageError(
        `${product} ${noun}: ${verb ? `unknown subcommand "${verb}"` : "missing subcommand"}`,
        `${product} ${noun} <${PRIMARY_VERBS[product].verbs.join(" | ")}>`,
      );
    return parseResource(product, verb, args.slice(2), false);
  }
  const verb = isResourceVerb(first) ? first : undefined;
  if (first !== undefined && verb === undefined && !first.startsWith("-"))
    throw new StorageUsageError(
      `${product}: unknown subcommand "${first}"`,
      noun ? `${product} <${noun} | ...>` : `${product} <${PRIMARY_VERBS[product].verbs.join(" | ")}>`,
    );
  // A bare `kv` or `r2` lists, as it always has. Wrangler's `d1`, `queues` words are the old ones, so they are not aliases.
  const alias = noun !== undefined || verb === "rename";
  return parseResource(product, verb ?? "list", verb ? args.slice(1) : args, alias);
}

/** The sentence a command answers with on Sproutboat Cloud, or `undefined` when the Cloud can serve it (or it is local). */
export function cloudUnavailable(route: Route): string | undefined {
  if (route.kind === "passthrough") return undefined;
  if (route.kind === "kv-contents") {
    if (!route.remote) return undefined;
    const what = route.area === "export" ? "kv export" : `kv ${route.area} ${route.verb} --remote`;
    return `${what} is not available on Sproutboat Cloud yet: there is no CLI access to a Cloud app's KV keys. Read and write them from your Worker (\`env.<BINDING>\`), or leave out --remote to work on the local KV that \`sproutboat dev\` uses.`;
  }
  const what = spell(route.product, route.verb);
  const noun = NOUN_OF[route.product];
  const instead = {
    kv: "KV has no CLI access to a Cloud app's keys yet; use the binding from your Worker.",
    d1: "To run SQL on a Cloud app's database use `sproutboat d1 execute <BINDING> --remote`, and `sproutboat d1 migrations apply <BINDING> --remote` for migrations.",
    r2: "To work with a Cloud app's objects use `sproutboat r2 object get|put|delete <BINDING>/<key>`.",
    queues: "A queue is a binding of its app: declare it under `queues` in the config and the Cloud runs its consumer.",
  }[route.product];
  const how =
    route.verb === "create"
      ? `Sproutboat Cloud creates a ${noun} when you deploy an app that binds one: declare the binding in your config and run \`sproutboat deploy\`.`
      : `On Sproutboat Cloud a ${noun} belongs to the app that declares its binding, and \`sproutboat deploy --dry-run\` lists the bindings it would send.`;
  return `${what} is not available on Sproutboat Cloud yet. ${how} ${instead}`;
}
