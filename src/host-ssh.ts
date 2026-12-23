/**
 * The transport for `deploy --host`: the user's own `ssh` binary, with their config, keys and jump hosts. The CLI stores
 * no key and no host. One connection is shared by every step (OpenSSH connection sharing) where the platform has it.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

export type ExecResult = { code: number; stdout: string; stderr: string };

export type RunOptions = {
  stdin?: Uint8Array | ReadableStream<Uint8Array>;
  timeoutMs?: number;
};

export type HeldSession = {
  /** The first line the script printed, which says whether it got what it holds. */
  line: string;
  /** Ends the session: the script's stdin closes and the remote process exits. */
  release(): Promise<void>;
};

export interface Transport {
  /** Runs `script` with `sh -c`, the arguments as `$1`, `$2`, and so on. */
  run(script: string, args?: readonly string[], options?: RunOptions): Promise<ExecResult>;
  /** Starts `script` and leaves it running until `release()` or until this process dies (its stdin is the CLI's pipe). */
  hold(script: string, args?: readonly string[]): Promise<HeldSession>;
  close(): Promise<void>;
}

export class SshError extends Error {}

/** `user@host`, a host name or an address, or an alias of the user's ssh config: never something ssh reads as an option. */
export function checkHost(host: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._@:%[\]-]*$/.test(host))
    throw new SshError(
      `"${host}" is not a host ssh can reach: use user@host, a host name or an alias from your ssh config`,
    );
  return host;
}

export const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** One command line for the remote login shell: `sh -c SCRIPT sh ARG...`, every word single-quoted. */
export function remoteCommand(script: string, args: readonly string[]): string {
  return ["sh", "-c", script, "sh", ...args].map(shellQuote).join(" ");
}

const REFUSED = /Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION|ControlPath|unix_listener/i;
const NO_SHARING = /ControlPath|unix_listener|ControlMaster|Control socket/i;

export type OpenOptions = { ssh?: string; sharing?: boolean };

export async function openSsh(host: string, options: OpenOptions = {}): Promise<Transport> {
  checkHost(host);
  const ssh = options.ssh ?? "ssh";
  let control: string[] = [];
  let dir: string | undefined;
  let socket: string | undefined;
  if ((options.sharing ?? process.platform !== "win32") && Bun.which(ssh) !== null) {
    // A short path under /tmp: the socket path must fit sockaddr_un, which a macOS temp directory does not.
    dir = await mkdtemp("/tmp/sbh-");
    socket = join(dir, "c");
    for (let attempt = 1; ; attempt += 1) {
      const master = Bun.spawn([ssh, "-M", "-N", "-S", socket, "-o", "ControlPersist=120", "--", host], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      const code = await master.exited;
      if (code === 0) {
        control = ["-S", socket, "-o", "ControlMaster=no"];
        break;
      }
      const stderr = (await new Response(master.stderr).text()).trim();
      // One retry for a dropped first connection (a reset, a banner timeout); a refusal to log in is not retried.
      if (attempt === 1 && code === 255 && !REFUSED.test(stderr)) {
        await Bun.sleep(1000);
        continue;
      }
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
      socket = undefined;
      if (!NO_SHARING.test(stderr)) throw new SshError(sshFailure(host, code, stderr));
      break;
    }
  }
  const base = (...extra: string[]) => [ssh, "-T", ...control, "-o", "ServerAliveInterval=15", ...extra, "--", host];
  return {
    async run(script, args = [], runOptions = {}) {
      const stdin = runOptions.stdin ?? "ignore";
      const proc = Bun.spawn([...base(), remoteCommand(script, args)], {
        stdin,
        stdout: "pipe",
        stderr: "pipe",
        timeout: runOptions.timeoutMs,
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    },
    async hold(script, args = []) {
      const proc = Bun.spawn([...base(), remoteCommand(script, args)], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      if (!text.includes("\n")) {
        const code = await proc.exited;
        throw new SshError(sshFailure(host, code, (await new Response(proc.stderr).text()).trim()));
      }
      return {
        line: text.slice(0, text.indexOf("\n")).trim(),
        async release() {
          await proc.stdin.end();
          // A cleared timer, not a sleep in a race: a pending sleep keeps the CLI alive until it fires.
          const timer = setTimeout(() => proc.kill(), 5000);
          await proc.exited;
          clearTimeout(timer);
        },
      };
    },
    async close() {
      if (socket !== undefined) {
        const exit = Bun.spawn([ssh, "-O", "exit", "-S", socket, "--", host], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        await exit.exited;
      }
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    },
  };
}

/** ssh exits 255 when it could not connect or log in; its own stderr says why, so that is what the user sees. */
export function sshFailure(host: string, code: number, stderr: string): string {
  const lines = stderr.split("\n").filter((line) => line.trim() !== "");
  const why = lines.slice(-3).join("\n  ");
  return `ssh to ${host} failed (exit ${code})${why === "" ? " with no message from ssh" : `:\n  ${why}`}`;
}
