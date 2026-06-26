/**
 * HTTP/1.1 response writer.
 *
 * A {@link ResponseWriter} accumulates status, headers and body, then serialises
 * to the wire. It supports two body framings:
 *   - fixed length via `Content-Length` (the default once a body is set), and
 *   - `Transfer-Encoding: chunked` for streamed bodies of unknown length.
 *
 * The connection layer owns the socket; the writer only produces bytes (or, in
 * streaming mode, calls a sink). This keeps the writer testable in isolation.
 */

import { Headers } from "./headers.js";

/**
 * Sink handed to a streaming producer. `write` enqueues a body chunk;
 * `end` finishes the response. Both are wired by the connection layer.
 */
export interface StreamSink {
  write(chunk: Buffer | string): void;
  end(): void;
}

/** A streaming body producer: receives a sink, resolves when done queuing. */
export type StreamProducer = (sink: StreamSink) => void | Promise<void>;

/** Standard reason phrases for the statuses we emit. */
export const REASON_PHRASES: Record<number, string> = {
  100: "Continue",
  101: "Switching Protocols",
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  206: "Partial Content",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  408: "Request Timeout",
  411: "Length Required",
  413: "Content Too Large",
  414: "URI Too Long",
  415: "Unsupported Media Type",
  416: "Range Not Satisfiable",
  426: "Upgrade Required",
  431: "Request Header Fields Too Large",
  500: "Internal Server Error",
  501: "Not Implemented",
  503: "Service Unavailable",
  505: "HTTP Version Not Supported",
};

export function reasonPhrase(status: number): string {
  return REASON_PHRASES[status] ?? "Unknown";
}

export class ResponseWriter {
  private statusCode = 200;
  private readonly headers = new Headers();
  private bodyBuf: Buffer | null = null;
  private sent = false;
  private streamProducer: StreamProducer | null = null;

  /** Set the response status code. Returns `this` for chaining. */
  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  get statusCodeValue(): number {
    return this.statusCode;
  }

  /** Append a header value (multi-value safe). */
  header(name: string, value: string): this {
    this.headers.append(name, value);
    return this;
  }

  /** Replace a header. */
  setHeader(name: string, value: string): this {
    this.headers.set(name, value);
    return this;
  }

  hasHeader(name: string): boolean {
    return this.headers.has(name);
  }

  getHeader(name: string): string | undefined {
    return this.headers.get(name);
  }

  /** Set a Buffer/string body. Content-Length is derived on serialise. */
  body(data: Buffer | string): this {
    this.bodyBuf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    return this;
  }

  /** Convenience: JSON body with the right content type. */
  json(value: unknown): this {
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    if (!this.headers.has("content-type")) {
      this.headers.set("content-type", "application/json; charset=utf-8");
    }
    this.bodyBuf = payload;
    return this;
  }

  /** Convenience: text/plain body. */
  text(value: string): this {
    if (!this.headers.has("content-type")) {
      this.headers.set("content-type", "text/plain; charset=utf-8");
    }
    this.bodyBuf = Buffer.from(value, "utf8");
    return this;
  }

  get hasBody(): boolean {
    return this.bodyBuf !== null;
  }

  /**
   * Switch this response into chunked-streaming mode. The `producer` is invoked
   * by the connection with a {@link StreamSink}; each `write` is emitted as a
   * `Transfer-Encoding: chunked` chunk and `end` writes the terminating chunk.
   * Mutually exclusive with `body()`/`json()`/`text()`.
   */
  stream(producer: StreamProducer): this {
    this.streamProducer = producer;
    return this;
  }

  /** Whether the handler requested streaming output. */
  get isStreaming(): boolean {
    return this.streamProducer !== null;
  }

  /** The registered producer (connection-internal use). */
  get producer(): StreamProducer | null {
    return this.streamProducer;
  }

  /** Read-only access to the accumulated headers (connection-internal use). */
  get headerBag(): Headers {
    return this.headers;
  }

  /**
   * Serialise the full response to a single Buffer.
   *
   * @param keepAlive whether the connection will be kept alive (controls the
   *   `Connection` header).
   * @param omitBody when true (HEAD responses) the body is excluded but the
   *   `Content-Length` reflecting the would-be body is preserved.
   */
  serialize(opts: { keepAlive: boolean; omitBody?: boolean }): Buffer {
    if (this.sent) {
      throw new Error("Response already serialised");
    }
    this.sent = true;

    const body = this.bodyBuf ?? Buffer.alloc(0);
    const statusAllowsBody = !STATUS_WITHOUT_BODY.has(this.statusCode);

    // Framing: always Content-Length here (chunked streaming uses the
    // ChunkedResponse helper below). For bodyless statuses, no Content-Length.
    if (statusAllowsBody) {
      this.headers.set("content-length", String(body.length));
    } else {
      this.headers.delete("content-length");
      this.headers.delete("transfer-encoding");
    }

    if (!this.headers.has("date")) {
      this.headers.set("date", new Date().toUTCString());
    }
    this.headers.set("connection", opts.keepAlive ? "keep-alive" : "close");

    const head = this.serializeHead();
    if (opts.omitBody || !statusAllowsBody || body.length === 0) {
      return head;
    }
    return Buffer.concat([head, body]);
  }

  private serializeHead(): Buffer {
    const lines: string[] = [];
    lines.push(`HTTP/1.1 ${this.statusCode} ${reasonPhrase(this.statusCode)}`);
    for (const line of this.headers.serialize()) {
      lines.push(line);
    }
    lines.push("", ""); // terminating CRLFCRLF
    return Buffer.from(lines.join("\r\n"), "latin1");
  }
}

/**
 * Statuses that MUST NOT include a message body (RFC 9110 §6.4.1 / §15).
 */
export const STATUS_WITHOUT_BODY = new Set<number>([204, 304]);

/**
 * Encode a single chunk for `Transfer-Encoding: chunked`.
 * Returns the size line + data + CRLF. An empty input encodes the terminating
 * zero-length chunk plus the final CRLF.
 */
export function encodeChunk(data: Buffer): Buffer {
  if (data.length === 0) {
    return Buffer.from("0\r\n\r\n", "latin1");
  }
  const sizeLine = Buffer.from(`${data.length.toString(16)}\r\n`, "latin1");
  return Buffer.concat([sizeLine, data, Buffer.from("\r\n", "latin1")]);
}

/**
 * Serialise the head of a chunked response (no Content-Length; chunked TE).
 */
export function serializeChunkedHead(
  statusCode: number,
  headers: Headers,
  keepAlive: boolean,
): Buffer {
  headers.delete("content-length");
  headers.set("transfer-encoding", "chunked");
  if (!headers.has("date")) {
    headers.set("date", new Date().toUTCString());
  }
  headers.set("connection", keepAlive ? "keep-alive" : "close");
  const lines: string[] = [`HTTP/1.1 ${statusCode} ${reasonPhrase(statusCode)}`];
  for (const line of headers.serialize()) lines.push(line);
  lines.push("", "");
  return Buffer.from(lines.join("\r\n"), "latin1");
}
