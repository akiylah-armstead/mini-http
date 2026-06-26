/**
 * Per-connection lifecycle.
 *
 * A {@link Connection} owns one TCP socket. It feeds incoming bytes to a
 * {@link RequestParser}, dispatches each complete request through the router,
 * writes the response, and manages HTTP/1.1 keep-alive semantics:
 *
 *   - requests are processed strictly in order (HTTP/1.1 pipelining), one
 *     response fully written before the next request is handled;
 *   - the connection is kept open unless either side signals `close`;
 *   - an injectable idle timer closes idle keep-alive connections.
 *
 * Fatal parse errors produce the mapped status code and close the socket.
 */

import type { Socket } from "node:net";
import { RequestParser } from "./parser.js";
import { Request, Router } from "./router.js";
import {
  ResponseWriter,
  reasonPhrase,
  encodeChunk,
  serializeChunkedHead,
} from "./response.js";
import {
  HttpParseError,
  type Clock,
  type ParsedRequest,
  type ServerLimits,
  type TimerHandle,
} from "./types.js";

export interface ConnectionOptions {
  router: Router;
  limits: ServerLimits;
  clock: Clock;
  /** Idle keep-alive timeout in ms. <= 0 disables the timer. */
  idleTimeoutMs: number;
  /** Called when the connection finally closes (for active-connection tracking). */
  onClose: (conn: Connection) => void;
  /** Whether the server is draining; if so we send `Connection: close`. */
  isDraining: () => boolean;
}

export class Connection {
  private readonly socket: Socket;
  private readonly opts: ConnectionOptions;
  private readonly parser: RequestParser;

  private processing = false;
  private closed = false;
  private closeAfterResponse = false;
  /** True while a request handler is running and its response not yet flushed. */
  private inFlight = false;

  private idleTimer: TimerHandle | null = null;

  constructor(socket: Socket, opts: ConnectionOptions) {
    this.socket = socket;
    this.opts = opts;
    this.parser = new RequestParser(opts.limits);

    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => this.destroy());
    socket.on("close", () => this.onSocketClose());
    socket.setNoDelay(true);

    this.armIdleTimer();
  }

  /** Whether a request is currently being handled (used during drain). */
  get isInFlight(): boolean {
    return this.inFlight;
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.clearIdleTimer();
    this.parser.push(chunk);
    void this.pump();
  }

  /**
   * Drain available requests from the parser, one at a time. Re-entrancy is
   * guarded by `processing` so overlapping `data` events serialise correctly.
   */
  private async pump(): Promise<void> {
    if (this.processing || this.closed) return;
    this.processing = true;
    try {
      for (;;) {
        let req: ParsedRequest | null;
        try {
          req = this.parser.next();
        } catch (err) {
          this.handleParseError(err);
          return;
        }
        if (req === null) break; // need more bytes

        this.inFlight = true;
        await this.handleRequest(req);
        this.inFlight = false;

        if (this.closeAfterResponse || this.closed) {
          this.endSocket();
          return;
        }
      }
    } finally {
      this.processing = false;
      if (!this.closed && !this.closeAfterResponse) {
        this.armIdleTimer();
      }
    }
  }

  private async handleRequest(req: ParsedRequest): Promise<void> {
    const res = new ResponseWriter();
    const draining = this.opts.isDraining();
    // Keep-alive only if the client wants it and we are not draining.
    let keepAlive = req.keepAlive && !draining;

    const resolution = this.opts.router.resolve(req.method, req.path);

    try {
      if (resolution.type === "not-found") {
        res.status(404).text("Not Found");
      } else if (resolution.type === "method-not-allowed") {
        res
          .status(405)
          .setHeader("allow", resolution.allow.join(", "))
          .text("Method Not Allowed");
      } else {
        const request = new Request(req, resolution.params);
        await this.opts.router.dispatch(resolution.handler, request, res);
      }
    } catch (err) {
      // Handler threw: emit a clean 500 if nothing was written yet.
      this.writeServerError(res, err);
      keepAlive = false;
    }

    if (!keepAlive) this.closeAfterResponse = true;

    const omitBody = req.method === "HEAD";

    // Streaming (chunked) response path.
    if (res.isStreaming && !omitBody) {
      await this.writeStreamingResponse(res, keepAlive);
      return;
    }

    let payload: Buffer;
    try {
      payload = res.serialize({ keepAlive, omitBody });
    } catch {
      // Response already serialised by a handler that managed its own writes;
      // nothing more to do.
      return;
    }
    this.write(payload);
  }

  /**
   * Drive a chunked-streaming response: emit the chunked head, then each chunk
   * the producer queues, then the terminating chunk. Chunks are buffered into a
   * small queue so a synchronous producer can `write` several times before the
   * promise settles.
   */
  private async writeStreamingResponse(
    res: ResponseWriter,
    keepAlive: boolean,
  ): Promise<void> {
    const producer = res.producer!;
    const head = serializeChunkedHead(res.statusCodeValue, res.headerBag, keepAlive);
    this.write(head);

    let ended = false;
    const sink = {
      write: (chunk: Buffer | string): void => {
        if (ended || this.closed) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (buf.length === 0) return; // a zero-length chunk would terminate early
        this.write(encodeChunk(buf));
      },
      end: (): void => {
        ended = true;
      },
    };

    try {
      await producer(sink);
    } finally {
      // Always terminate the chunked stream.
      this.write(encodeChunk(Buffer.alloc(0)));
    }
  }

  private writeServerError(res: ResponseWriter, err: unknown): void {
    // Best-effort: if the writer was already used, build a fresh one.
    try {
      res.status(500).text("Internal Server Error");
    } catch {
      /* ignore */
    }
    if (process.env["MINI_HTTP_DEBUG"]) {
      // eslint-disable-next-line no-console
      console.error("[mini-http] handler error:", err);
    }
  }

  private handleParseError(err: unknown): void {
    if (err instanceof HttpParseError) {
      const status = err.statusCode;
      const body = `${status} ${reasonPhrase(status)}`;
      const lines = [
        `HTTP/1.1 ${status} ${reasonPhrase(status)}`,
        "Content-Type: text/plain; charset=utf-8",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "Connection: close",
        "",
        body,
      ];
      this.write(Buffer.from(lines.join("\r\n"), "latin1"));
    }
    this.closeAfterResponse = true;
    this.endSocket();
  }

  private write(buf: Buffer): void {
    if (this.closed) return;
    this.socket.write(buf);
  }

  private endSocket(): void {
    if (this.closed) return;
    this.clearIdleTimer();
    // Flush then half-close; the socket 'close' event finalises cleanup.
    this.socket.end();
  }

  /** Ask the connection to close after the in-flight response (graceful). */
  requestClose(): void {
    this.closeAfterResponse = true;
    if (!this.inFlight && !this.processing) {
      this.endSocket();
    }
  }

  /** Hard close (drop the socket immediately). */
  destroy(): void {
    if (this.closed) return;
    this.clearIdleTimer();
    this.socket.destroy();
  }

  private onSocketClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.opts.onClose(this);
  }

  // ---- idle timer --------------------------------------------------------

  private armIdleTimer(): void {
    if (this.opts.idleTimeoutMs <= 0 || this.closed) return;
    this.clearIdleTimer();
    this.idleTimer = this.opts.clock.setTimer(() => {
      this.idleTimer = null;
      // Only close if genuinely idle (no request mid-flight).
      if (!this.inFlight && !this.processing) {
        this.endSocket();
      }
    }, this.opts.idleTimeoutMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      this.opts.clock.clearTimer(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
