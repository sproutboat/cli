/**
 * `d1 migrations list | apply --host user@box`: the CLI's own migration logic (d1-cli.ts) with a Runner that executes the SQL
 * on the box, over the same ssh transport as `deploy --host`. sproutd has no D1 endpoint (it is the runtime, as workerd is),
 * so the SQL runs in the install's Bun against the app's database file under the state folder, beside the live app.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { checkAppName } from "./host-deploy";
import { HostError, Reported, sshBox, type Box } from "./host-box";
import { D1_RUN } from "./host-scripts";
import { boxArch } from "./sproutd-kit";
import { count, createHostIo, type HostIo, type OutputStyle, type Verbosity, type Writer } from "./host-output";
import { openSsh, SshError, type Transport } from "./host-ssh";
import { CloudError } from "./cloud";
import {
  applyMigrations,
  D1QueryError,
  listMigrations,
  localRunner,
  requireMigrationsFolder,
  type D1Io,
  type MigrationReport,
  type MigrationsOptions,
  type Runner,
  type Statement,
  type StatementResult,
} from "./d1-cli";
import { isSafeInteger, isString, jsonObject, parseJsonValue } from "./json";
import { splitSql } from "./sql-split";

const BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type HostMigrationsInput = {
  command: "list" | "apply";
  host: string;
  /** The app's name: its folder on the box and in the state folder. */
  name: string;
  binding: string;
  dir: string;
  /** Whether `migrations_dir` was set: the message for a missing folder differs. */
  dirConfigured: boolean;
  configFile: string;
  options: MigrationsOptions;
  verbosity: Verbosity;
  interactive: boolean;
  confirm(question: string): Promise<boolean>;
};

export type HostMigrationsDeps = {
  box: Pick<Box, "probe" | "appState" | "lock">;
  transport: Transport;
  io: HostIo;
};

export type DatabaseSpot = { state: string; name: string; binding: string; bun: string; mode: "read" | "write" };

/** The Runner for one app's database on the box: one ssh exec, and so one transaction, for each `run`. */
export function hostRunner(transport: Transport, spot: DatabaseSpot, label: string): Runner {
  return {
    label,
    async run(statements) {
      const parts = statements.flatMap((entry: Statement, at) =>
        (entry.params === undefined ? splitSql(entry.sql) : [entry.sql]).map((sql) => ({
          sql,
          params: entry.params,
          at,
        })),
      );
      const stdin = new TextEncoder().encode(JSON.stringify({ statements: parts }));
      const run = await transport.run(D1_RUN, [spot.state, spot.name, spot.binding, spot.bun, spot.mode], { stdin });
      if (run.code !== 0)
        throw new HostError(`the SQL step failed on the box (exit ${run.code}): ${run.stderr.trim() || "no message"}`);
      return parseAnswer(run.stdout, label);
    },
  };
}

function parseAnswer(stdout: string, label: string): StatementResult[] {
  const line = stdout.trim().split("\n").pop() ?? "";
  const answer = jsonObject(parseJsonValue(line));
  if (answer === undefined || answer === null)
    throw new HostError(`the box answered something that is not JSON: ${line.slice(0, 200)}`);
  if (answer.ok === true) {
    const list = Array.isArray(answer.results) ? answer.results : [];
    return list.map((entry) => {
      const item = jsonObject(entry);
      return {
        results: Array.isArray(item?.results)
          ? item.results.flatMap((row) => {
              const parsed = jsonObject(row);
              return parsed ? [parsed] : [];
            })
          : [],
        success: item?.success !== false,
        meta: jsonObject(item?.meta ?? null) ?? {},
      };
    });
  }
  if (answer.refused === "capture")
    throw new HostError(
      `${label} has backup capture on, so it is written through the app only: a write from here would be missing from the capture`,
    );
  if (answer.refused === "no-bun")
    throw new HostError(
      "this install of sproutd has no Bun (it was installed with --no-bun), and the migration SQL runs in Bun on the box: run the installer on the box again without --no-bun",
    );
  const message = isString(answer.error) ? answer.error : "the database answered with an error";
  if (answer.refused === "open")
    throw new HostError(
      `could not open the database of ${label}: ${message}. If sproutd runs with a user for each app (a root install), its data belongs to the app's user and this login cannot reach it`,
    );
  throw new D1QueryError(message, isSafeInteger(answer.statement) ? answer.statement : undefined);
}

/** `d1 migrations` output as `deploy --host` prints: a status line for each step, names on the lines of `list`. */
export function hostReport(
  io: HostIo,
  input: Pick<HostMigrationsInput, "command" | "name" | "verbosity">,
): MigrationReport {
  const shown = input.verbosity !== "quiet";
  return {
    nothing: () => io.step("ok", "migrations", "none to apply", { final: true }),
    pending: (names) => {
      io.step("ok", "pending", count(names.length, "migration"), { final: input.command === "list" });
      if (input.command === "list" || shown) for (const name of names) io.list(`    ${name}`);
    },
    applied: (name) => io.step("ok", name, "applied"),
    failed: (name) => io.step("fail", name, "failed and was rolled back"),
    finished: (done) => io.step("ok", "migrated", `${count(done, "migration")} on ${input.name}`, { final: true }),
  };
}

/** The box has to be one with a sproutd state folder to reach: its daemon does not have to be up, since only files are touched. */
function refuseBoxForData(system: string, installed: boolean, state: string | undefined, host: string): string {
  if (boxArch(system) === undefined)
    throw new HostError(`sproutd runs on Linux x86-64 and arm64 only, and ${host} is ${system}`);
  if (!installed)
    throw new HostError(
      `sproutd is not installed as a service on ${host}. On the box, run:\n  curl -fsSL https://sproutboat.com/sproutd/install.sh | sh\n  sproutd service install`,
    );
  if (state === undefined)
    throw new HostError(`could not read the state folder from the sproutd service unit on ${host}`);
  return state;
}

export async function migrateOnHost(input: HostMigrationsInput, deps: HostMigrationsDeps): Promise<void> {
  const { box, transport, io } = deps;
  checkAppName(input.name);
  if (!BINDING_NAME.test(input.binding))
    throw new HostError(`"${input.binding}" is not a binding name this tool can address on a box`);
  requireMigrationsFolder(input.dir, input.dirConfigured, input.configFile);
  const info = await box.probe();
  const state = refuseBoxForData(info.system, info.installed, info.state, input.host);
  io.head(input.name, input.host, info.version);
  const app = await box.appState(input.name);
  if (!app.exists)
    throw new HostError(
      `${input.name} is not deployed on ${input.host} (there is no ${info.apps}/${input.name}): run \`sproutboat deploy --host ${input.host}\` first`,
    );
  const bun = info.bin === undefined ? "" : info.bin.replace(/\/daemon\/bin\/sproutd$/, "/bun/bun");
  const spot: DatabaseSpot = {
    state,
    name: input.name,
    binding: input.binding,
    bun,
    mode: input.command === "apply" ? "write" : "read",
  };
  io.detail(`database  ${state}/data/${input.name}/d1/${input.binding}.sqlite`);
  io.detail(`table     ${input.options.table ?? "d1_migrations"}`);
  const runner = hostRunner(transport, spot, `${input.name} database ${input.binding} on ${input.host}`);
  const d1io: D1Io = {
    log: (line) => io.detail(line),
    interactive: input.interactive,
    tty: false,
    confirm: input.confirm,
    report: hostReport(io, input),
  };
  const lock = input.command === "apply" ? await box.lock(input.name) : undefined;
  try {
    if (input.command === "list") await listMigrations(runner, input.dir, d1io, input.options);
    else await applyMigrations(runner, input.dir, d1io, input.options);
  } catch (error) {
    if (error instanceof CloudError) {
      for (const line of error.message.split("\n")) io.why(line);
      throw new Reported(1);
    }
    throw error;
  } finally {
    await lock?.release();
  }
}

/** Opens the ssh connection, runs the command and prints what it says. Returns the exit code. */
export async function migrateOverSsh(input: HostMigrationsInput, style: OutputStyle, write: Writer): Promise<number> {
  const io = createHostIo(style, write);
  let transport: Transport | undefined;
  try {
    transport = await openSsh(input.host);
    await migrateOnHost(input, { box: sshBox(transport), transport, io });
    return 0;
  } catch (error) {
    if (error instanceof Reported) return error.exitCode;
    if (error instanceof HostError || error instanceof SshError || error instanceof CloudError) {
      io.step("fail", error.message);
      return 1;
    }
    throw error;
  } finally {
    await transport?.close();
  }
}

/** A sproutd state folder on this machine: the same database file the server's app opens, reached without ssh. */
export function sproutdStateRunner(state: string, name: string, binding: string): Runner {
  checkAppName(name);
  if (!BINDING_NAME.test(binding)) throw new CloudError(`"${binding}" is not a binding name this tool can address`);
  const root = resolve(state, "data");
  if (!existsSync(root))
    throw new CloudError(
      `${state} is not a sproutd state folder: it has no data folder (a service's is ~/.local/share/sproutd/state)`,
    );
  const path = resolve(root, name, "d1", `${binding}.sqlite`);
  if (existsSync(`${path}.ltx`) || existsSync(`${path}.ltx.lock`))
    throw new CloudError(
      `${name} database ${binding} has backup capture on, so it is written through the app only: a write from here would be missing from the capture`,
    );
  return localRunner(path, `${name} database ${binding} in ${state}`);
}
