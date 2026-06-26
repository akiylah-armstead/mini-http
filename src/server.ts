/**
 * The TCP accept loop and server lifecycle.
 *
 * {@link HttpServer} wraps a Node `net.Server`, wiring each accepted socket to a
 * {@link Connection}. It exposes a small, promise-friendly API:
 *
 *   const server = new HttpServer(router);
 *   await server.listen(0);          // ephemeral port
 *   const { port } = server.address;
 *   ...
 *   await server.close();            // graceful: stop accepting, drain
 *
 * Graceful shutdown stops accepting new connections, asks each idle keep-alive
 * connection to close, lets in-flight requests finish, and resolves once every
 * connection is gone (or a force timeout elapses).
 */

import net, { type Server as NetServer, type Socket } from "node:net";
import { Connection } from "./connection.js";
import { Router } from "./router.js";
import {
  DEFAULT_LIMITS,
  systemClock,
  type Clock,
  type ServerLimits,
} from "./types.js";

export interface HttpServerOptions {
  router?: Router;
  limits?: Partial<ServerLimits>;
  clock?: Clock;
  /** Idle keep-alive timeout in ms (default 30s). */
  idleTimeoutMs?: number;
  /** Max time to wait for in-flight requests during close (default 10s). */
  shutdownGraceMs?: number;
}

export interface ListenAddress {
  port: number;
  address: string;
  family: string;
}

export class HttpServer {
  readonly router: Router;
  private readonly limits: ServerLimits;
  private readonly clock: Clock;
  private readonly idleTimeoutMs: number;
  private readonly shutdownGraceMs: number;

  private readonly net: NetServer;
  private readonly connections = new Set<Connection>();
  private draining = false;
  private listening = false;

  constructor(router?: Router, options: HttpServerOptions = {}) {
    this.router = router ?? options.router ?? new Router();
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.clock = options.clock ?? systemClock;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
    this.shutdownGraceMs = options.shutdownGraceMs ?? 10_000;

    this.net = net.createServer({ pauseOnConnect: false }, (socket) =>
      this.onConnection(socket),
    );
  }

  private onConnection(socket: Socket): void {
    if (this.draining) {
      // Refuse new work once draining has begun.
      socket.destroy();
      return;
    }
    const conn = new Connection(socket, {
      router: this.router,
      limits: this.limits,
      clock: this.clock,
      idleTimeoutMs: this.idleTimeoutMs,
      isDraining: () => this.draining,
      onClose: (c) => this.connections.delete(c),
    });
    this.connections.add(conn);
  }

  /** Begin listening. Resolves once the socket is bound. */
  listen(port = 0, host = "127.0.0.1"): Promise<ListenAddress> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error): void => {
        this.net.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        this.net.removeListener("error", onError);
        this.listening = true;
        resolve(this.address);
      };
      this.net.once("error", onError);
      this.net.once("listening", onListening);
      this.net.listen(port, host);
    });
  }

  get address(): ListenAddress {
    const addr = this.net.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Server is not listening on a TCP port");
    }
    return { port: addr.port, address: addr.address, family: addr.family };
  }

  get isListening(): boolean {
    return this.listening;
  }

  get activeConnections(): number {
    return this.connections.size;
  }

  /**
   * Graceful shutdown. Stops accepting, signals every connection to close after
   * its in-flight response, and resolves when all are gone. After
   * `shutdownGraceMs` any stragglers are force-destroyed.
   */
  async close(): Promise<void> {
    if (!this.listening && this.connections.size === 0) {
      return;
    }
    this.draining = true;
    this.listening = false;

    // Stop accepting new connections.
    const stopAccepting = new Promise<void>((resolve) => {
      this.net.close(() => resolve());
    });

    // Ask each connection to close after finishing in-flight work.
    for (const conn of this.connections) {
      conn.requestClose();
    }

    await Promise.race([this.waitForDrain(), delay(this.shutdownGraceMs)]);

    // Force-close any remaining connections.
    for (const conn of this.connections) {
      conn.destroy();
    }

    await stopAccepting;
  }

  private async waitForDrain(): Promise<void> {
    // Shutdown bookkeeping uses the real timer intentionally: the injectable
    // clock governs idle-timeout semantics, not the drain loop, so a faked
    // clock in tests must not stall graceful close.
    while (this.connections.size > 0) {
      await delay(10);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

/**
 * Convenience factory mirroring `http.createServer`-style ergonomics.
 */
export function createServer(
  configure?: (router: Router) => void,
  options?: HttpServerOptions,
): HttpServer {
  const router = options?.router ?? new Router();
  if (configure) configure(router);
  return new HttpServer(router, options);
}
