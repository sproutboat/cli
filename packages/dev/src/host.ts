/**
 * What serves a dev worker on a stable address: one proxy on the public port in front of the current candidate (a sprout
 * process with its broker), swapped make-before-break, so a failed replacement leaves the last good one serving. Shared by
 * `sproutboat dev` (a project directory) and the library engine (a bundle); neither is known here.
 */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { connect } from "node:net";
import { resolve } from "node:path";
import type { Broker } from "@sproutboat/wire";
import { devAssetResponse } from "./dev-assets";
import { emitLog, type DevLog } from "./log";

export type Running = {
  sprout: Bun.Subprocess;
  sproutPath: string;
  artifactDir: string;
  broker: Broker;
  stopBroker: () => void;
  /** Set before a kill we initiated, so its exit code is not reported as a crash. */
  expected: boolean;
  port: number;
  transferPort?: number;
  enableDispatch: () => void;
  disableDispatch: () => void;
};

type SocketRelay = {
  url: string;
  protocols: string[];
  queued: Array<string | Uint8Array<ArrayBuffer>>;
  upstream?: WebSocket;
};

const socketRelay: Bun.WebSocketHandler<SocketRelay> = {
  open(client) {
    const relay = client.data;
    const upstream = new WebSocket(relay.url, relay.protocols);
    upstream.binaryType = "arraybuffer";
    relay.upstream = upstream;
    upstream.addEventListener("open", () => {
      for (const frame of relay.queued.splice(0)) upstream.send(frame);
    });
    upstream.addEventListener("message", (event) => {
      if (client.readyState !== 1) return;
      // SAFETY: binaryType is "arraybuffer", so a frame is a string or an ArrayBuffer.
      client.send(event.data as string | ArrayBuffer);
    });
    upstream.addEventListener("close", (event) => {
      // 1005 and 1006 are reserved for the receiver to report; they cannot be sent.
      const code =
        event.code >= 1000 && event.code < 5000 && event.code !== 1005 && event.code !== 1006 ? event.code : 1000;
      client.close(code, event.reason);
    });
    upstream.addEventListener("error", () => client.close(1011, "sprout unavailable"));
  },
  message(client, message) {
    const upstream = client.data.upstream;
    const frame = message instanceof Uint8Array ? new Uint8Array(message) : message;
    if (upstream && upstream.readyState === 1) upstream.send(frame);
    else client.data.queued.push(frame);
  },
  close(client, code, reason) {
    const upstream = client.data.upstream;
    if (!upstream || upstream.readyState > 1) return;
    try {
      upstream.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {}
  },
};

export function stopCandidate(running: Running): void {
  if (running.expected) return;
  running.expected = true;
  running.disableDispatch();
  running.sprout.kill(9);
  running.stopBroker();
  // Every candidate owns an isolated snapshot. Once it is no longer serving,
  // remove it so repeated edits do not grow the build directory forever.
  void rm(running.artifactDir, { recursive: true, force: true });
}

/** Pick an unused loopback port without keeping it reserved; the tiny race beats interrupting the current server just to
 * discover a bad replacement. */
export function candidatePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop();
  if (port === undefined) throw new Error("could not allocate a candidate port");
  return port;
}

/** Readiness is a bounded TCP connect, never an application request: booting a
 * candidate must not execute user code or wait forever on a handler. */
export function tcpReady(port: number, timeout: number): Promise<boolean> {
  return new Promise((resolveReady) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (ready: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolveReady(ready);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(timeout, () => finish(false));
  });
}

export async function waitUntilReady(running: Running): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (running.expected) throw new Error("candidate stopped before becoming ready");
    const exited = await Promise.race([running.sprout.exited.then(() => true), Bun.sleep(30).then(() => false)]);
    if (exited) throw new Error("candidate sprout exited before becoming ready");
    if (await tcpReady(running.port, Math.min(250, deadline - Date.now()))) return;
  }
  throw new Error("candidate sprout did not become ready within 3s");
}

export type DevHostOptions = {
  /** Address of the stable proxy. Default 127.0.0.1. */
  host?: string;
  /** 0 picks a free port; read it back from `port`. */
  port: number;
  /** A candidate that is already ready: the proxy binds only once something good is serving. */
  running: Running;
  /** Whether the current candidate's `assets/` directory answers before the sprout does (the project's config says so). */
  hasAssets?: () => boolean;
  log?: DevLog;
  /** The serving candidate exited on its own (not a swap, not a stop). */
  onExit?: (code: number) => void;
};

export class DevHost {
  private constructor(
    private readonly proxy: ReturnType<typeof Bun.serve>,
    private readonly state: { running: Running; activePort: number; activeTransferPort: number | undefined },
    private readonly log: DevLog,
    private readonly onExit: ((code: number) => void) | undefined,
  ) {}

  /** Binds the stable address in front of `running`, which it stops itself if the bind fails. */
  static start(options: DevHostOptions): DevHost {
    const log = options.log ?? emitLog;
    const state = {
      running: options.running,
      activePort: options.running.port,
      activeTransferPort: options.running.transferPort,
    };
    let proxy: ReturnType<typeof Bun.serve>;
    try {
      proxy = Bun.serve<SocketRelay>({
        hostname: options.host ?? "127.0.0.1",
        port: options.port,
        maxRequestBodySize: 5 * 1024 * 1024 * 1024,
        websocket: socketRelay,
        fetch(request, server) {
          const target = new URL(request.url);
          // A WebSocket upgrade cannot go through fetch(): relay it, frame by frame, to the sprout.
          if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
            target.protocol = "ws:";
            target.host = `127.0.0.1:${state.activePort}`;
            const protocols = request.headers.get("sec-websocket-protocol");
            const data: SocketRelay = {
              url: target.toString(),
              protocols: protocols ? protocols.split(",").map((entry) => entry.trim()) : [],
              queued: [],
            };
            if (server.upgrade(request, { data })) return undefined;
            return new Response("WebSocket upgrade failed", { status: 400 });
          }
          const assetsDir = resolve(state.running.artifactDir, "assets");
          if (options.hasAssets?.() && existsSync(assetsDir)) {
            const served = devAssetResponse(request, assetsDir);
            if (served !== null) return served;
          }
          const directTransfer = /^\/__sb\/r2\/transfer\/[A-Za-z_][A-Za-z0-9_]*\/[0-9a-f]{24}$/.test(target.pathname);
          if (directTransfer) server.timeout(request, 255);
          if (directTransfer && !state.activeTransferPort)
            return new Response("direct transfers unavailable", { status: 503 });
          target.host = `127.0.0.1:${directTransfer ? state.activeTransferPort : state.activePort}`;
          return fetch(target, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            redirect: "manual",
          }).catch(() => new Response("sprout unavailable", { status: 502 }));
        },
      });
    } catch (error) {
      stopCandidate(options.running);
      throw error;
    }
    const host = new DevHost(proxy, state, log, options.onExit);
    host.watchExit(options.running);
    return host;
  }

  get port(): number {
    // SAFETY: a listening Bun server always has a port.
    return this.proxy.port as number;
  }

  get running(): Running {
    return this.state.running;
  }

  /** Routes to `next` (which must be ready) and stops the one it replaces. */
  swap(next: Running): void {
    const previous = this.state.running;
    previous.disableDispatch();
    next.enableDispatch();
    this.state.running = next;
    this.state.activePort = next.port;
    this.state.activeTransferPort = next.transferPort;
    stopCandidate(previous);
    this.watchExit(next);
  }

  /** Closes open sockets too: a graceful stop waits for a WebSocket the browser keeps open. */
  stop(): void {
    this.proxy.stop(true);
    stopCandidate(this.state.running);
  }

  private watchExit(running: Running): void {
    void running.sprout.exited.then((code) => {
      if (running.expected || code === 0) return;
      this.log({ kind: "error", message: `sprout exited with status ${code}: fix it and save to rebuild` });
      this.onExit?.(code);
    });
  }
}
