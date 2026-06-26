/**
 * Incremental HTTP/1.1 request parser.
 *
 * The parser is a byte-fed state machine. Bytes arrive in arbitrary chunks
 * (TCP gives no message framing), so every state must tolerate being suspended
 * mid-token and resumed when more bytes arrive. It also supports pipelining:
 * after a request is fully parsed, leftover bytes belong to the next request on
 * the same connection.
 *
 * Usage:
 *   const parser = new RequestParser(limits);
 *   parser.push(chunk);
 *   let req;
 *   while ((req = parser.next()) !== null) { handle(req); }
 *
 * `next()` returns a fully decoded {@link ParsedRequest} when one is available,
 * or `null` when more bytes are needed. Fatal protocol errors throw
 * {@link HttpParseError}; the caller is expected to emit the mapped status and
 * close the connection.
 *
 * References: RFC 9112 (HTTP/1.1 message syntax), RFC 9110 (semantics).
 */

import { Headers } from "./headers.js";
import {
  HttpParseError,
  type ParsedRequest,
  type RequestLine,
  type ServerLimits,
} from "./types.js";

const CR = 0x0d;
const LF = 0x0a;

/** Top-level parser phases. */
enum Phase {
  RequestLine,
  Headers,
  BodyContentLength,
  BodyChunked,
  Done,
}

/** Sub-state for chunked transfer decoding. */
enum ChunkPhase {
  Size,
  Data,
  DataCRLF,
  Trailer,
}

/**
 * A growable byte buffer that supports efficient "consume from the front"
 * without repeatedly reallocating on every small read. We keep a read offset
 * and only compact when it grows large relative to the buffer.
 */
class ByteQueue {
  private buf: Buffer = Buffer.alloc(0);
  private readOffset = 0;

  get length(): number {
    return this.buf.length - this.readOffset;
  }

  push(chunk: Buffer): void {
    if (this.length === 0) {
      // Fast path: nothing pending, just adopt the chunk.
      this.buf = chunk;
      this.readOffset = 0;
      return;
    }
    this.buf = Buffer.concat([this.buf.subarray(this.readOffset), chunk]);
    this.readOffset = 0;
  }

  /** Byte at relative index `i` (0 == next unread byte). */
  at(i: number): number {
    return this.buf[this.readOffset + i]!;
  }

  /**
   * Index of the next CRLF at or after relative position `from`, or -1.
   * Returns the relative index of the CR.
   */
  indexOfCRLF(from = 0): number {
    const start = this.readOffset + from;
    for (let i = start; i + 1 < this.buf.length; i++) {
      if (this.buf[i] === CR && this.buf[i + 1] === LF) {
        return i - this.readOffset;
      }
    }
    return -1;
  }

  /** Read `n` bytes from the front as a Buffer copy and advance. */
  take(n: number): Buffer {
    const out = Buffer.from(this.buf.subarray(this.readOffset, this.readOffset + n));
    this.advance(n);
    return out;
  }

  /** Read a line up to (not including) the CRLF at relative index `crlf`. */
  takeLine(crlf: number): string {
    const line = this.buf.toString("latin1", this.readOffset, this.readOffset + crlf);
    this.advance(crlf + 2); // skip the CRLF
    return line;
  }

  advance(n: number): void {
    this.readOffset += n;
    if (this.readOffset >= this.buf.length) {
      this.buf = Buffer.alloc(0);
      this.readOffset = 0;
    } else if (this.readOffset > 64 * 1024 && this.readOffset * 2 > this.buf.length) {
      // Compact to avoid unbounded growth of the consumed prefix.
      this.buf = Buffer.from(this.buf.subarray(this.readOffset));
      this.readOffset = 0;
    }
  }

  peekAll(): Buffer {
    return this.buf.subarray(this.readOffset);
  }
}

/** Mutable accumulator for the request currently being parsed. */
interface InProgress {
  line: RequestLine;
  headers: Headers;
  headerBytes: number;
  headerCount: number;
  keepAlive: boolean;
  // Body assembly
  bodyChunks: Buffer[];
  bodyLength: number;
  contentLength: number; // for fixed-length bodies
  // Chunked decoding
  chunkPhase: ChunkPhase;
  chunkRemaining: number;
}

export class RequestParser {
  private readonly queue = new ByteQueue();
  private phase: Phase = Phase.RequestLine;
  private current: InProgress | null = null;
  private readonly limits: ServerLimits;

  constructor(limits: ServerLimits) {
    this.limits = limits;
  }

  /** Feed raw bytes received from the socket. */
  push(chunk: Buffer): void {
    this.queue.push(chunk);
  }

  /** Bytes buffered but not yet consumed. */
  get buffered(): number {
    return this.queue.length;
  }

  /**
   * Attempt to produce the next complete request. Returns `null` if more bytes
   * are needed. Throws {@link HttpParseError} on a fatal protocol violation.
   */
  next(): ParsedRequest | null {
    // Drive the state machine until we either complete a request or run out of
    // bytes to make progress.
    for (;;) {
      switch (this.phase) {
        case Phase.RequestLine: {
          if (!this.parseRequestLine()) return null;
          break;
        }
        case Phase.Headers: {
          if (!this.parseHeaders()) return null;
          break;
        }
        case Phase.BodyContentLength: {
          if (!this.parseFixedBody()) return null;
          break;
        }
        case Phase.BodyChunked: {
          if (!this.parseChunkedBody()) return null;
          break;
        }
        case Phase.Done: {
          return this.finishRequest();
        }
      }
    }
  }

  // ---- Request line ------------------------------------------------------

  private parseRequestLine(): boolean {
    const crlf = this.queue.indexOfCRLF();
    if (crlf === -1) {
      if (this.queue.length > this.limits.maxRequestLineBytes) {
        throw new HttpParseError("uri-too-long", "Request line exceeds limit");
      }
      return false; // need more bytes
    }
    if (crlf === 0) {
      // RFC 9112 §2.2: a server SHOULD ignore at least one empty line before
      // the request line (stray CRLF from a previous message).
      this.queue.advance(2);
      return true; // re-enter request-line phase
    }
    if (crlf > this.limits.maxRequestLineBytes) {
      throw new HttpParseError("uri-too-long", "Request line exceeds limit");
    }
    const line = this.queue.takeLine(crlf);
    const parts = line.split(" ");
    if (parts.length !== 3) {
      throw new HttpParseError("malformed", "Malformed request line");
    }
    const [method, target, version] = parts as [string, string, string];
    if (!isToken(method)) {
      throw new HttpParseError("malformed", "Invalid method token");
    }
    if (target.length === 0) {
      throw new HttpParseError("malformed", "Empty request target");
    }
    const { major, minor } = parseHttpVersion(version);
    if (major !== 1) {
      throw new HttpParseError("version-not-supported", `Unsupported HTTP version ${version}`);
    }

    const qIdx = target.indexOf("?");
    const path = qIdx === -1 ? target : target.slice(0, qIdx);
    const rawQuery = qIdx === -1 ? "" : target.slice(qIdx + 1);

    this.current = {
      line: {
        method,
        target,
        path: decodePath(path),
        rawQuery,
        versionMajor: major,
        versionMinor: minor,
      },
      headers: new Headers(),
      headerBytes: 0,
      headerCount: 0,
      // HTTP/1.1 defaults to keep-alive; HTTP/1.0 defaults to close.
      keepAlive: minor >= 1,
      bodyChunks: [],
      bodyLength: 0,
      contentLength: 0,
      chunkPhase: ChunkPhase.Size,
      chunkRemaining: 0,
    };
    this.phase = Phase.Headers;
    return true;
  }

  // ---- Headers -----------------------------------------------------------

  private parseHeaders(): boolean {
    const cur = this.current!;
    for (;;) {
      const crlf = this.queue.indexOfCRLF();
      if (crlf === -1) {
        if (this.queue.length > this.limits.maxHeaderBytes) {
          throw new HttpParseError("headers-too-large", "Header section exceeds limit");
        }
        return false; // need more bytes
      }
      if (crlf === 0) {
        // Blank line terminates the header section.
        this.queue.advance(2);
        this.finalizeHeaders();
        return true;
      }

      cur.headerBytes += crlf + 2;
      if (cur.headerBytes > this.limits.maxHeaderBytes) {
        throw new HttpParseError("headers-too-large", "Header section exceeds limit");
      }
      const raw = this.queue.takeLine(crlf);

      // Obsolete line folding (leading SP/HT) is not allowed in HTTP/1.1
      // (RFC 9112 §5.2): such a message must be rejected.
      if (raw.startsWith(" ") || raw.startsWith("\t")) {
        throw new HttpParseError("malformed", "Obsolete header line folding is not supported");
      }

      const colon = raw.indexOf(":");
      if (colon <= 0) {
        throw new HttpParseError("malformed", "Header missing field name");
      }
      const name = raw.slice(0, colon);
      if (!isToken(name)) {
        throw new HttpParseError("malformed", "Invalid header field name");
      }
      // Field value: trim optional leading/trailing whitespace (OWS).
      const value = raw.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");

      cur.headerCount += 1;
      if (cur.headerCount > this.limits.maxHeaderCount) {
        throw new HttpParseError("headers-too-large", "Too many header fields");
      }
      cur.headers.append(name, value);
    }
  }

  /**
   * Decide framing once all headers are known. Sets up the body phase and
   * computes keep-alive intent.
   */
  private finalizeHeaders(): void {
    const cur = this.current!;
    const headers = cur.headers;

    // Connection header overrides version default.
    const connection = headers.get("connection");
    if (connection) {
      const tokens = connection
        .toLowerCase()
        .split(",")
        .map((t) => t.trim());
      if (tokens.includes("close")) cur.keepAlive = false;
      else if (tokens.includes("keep-alive")) cur.keepAlive = true;
    }

    const te = headers.get("transfer-encoding");
    const clHeader = headers.getAll("content-length");

    if (te !== undefined) {
      // RFC 9112 §6.1: chunked must be the final (here: only) encoding.
      const encodings = te
        .toLowerCase()
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      const last = encodings[encodings.length - 1];
      if (last !== "chunked") {
        throw new HttpParseError(
          "unsupported-transfer-encoding",
          `Unsupported Transfer-Encoding: ${te}`,
        );
      }
      for (const enc of encodings) {
        if (enc !== "chunked" && enc !== "identity") {
          throw new HttpParseError(
            "unsupported-transfer-encoding",
            `Unsupported transfer coding: ${enc}`,
          );
        }
      }
      // RFC 9112 §6.1: if both TE and Content-Length are present the message is
      // suspect (request smuggling); reject it.
      if (clHeader.length > 0) {
        throw new HttpParseError(
          "malformed",
          "Both Transfer-Encoding and Content-Length present",
        );
      }
      cur.chunkPhase = ChunkPhase.Size;
      this.phase = Phase.BodyChunked;
      return;
    }

    if (clHeader.length > 0) {
      // Multiple Content-Length values: must all agree, else reject.
      const values = new Set<string>();
      for (const v of clHeader) {
        for (const part of v.split(",")) values.add(part.trim());
      }
      if (values.size !== 1) {
        throw new HttpParseError("malformed", "Conflicting Content-Length values");
      }
      const only = [...values][0]!;
      if (!/^\d+$/.test(only)) {
        throw new HttpParseError("malformed", "Invalid Content-Length");
      }
      const len = Number(only);
      if (!Number.isSafeInteger(len)) {
        throw new HttpParseError("malformed", "Content-Length out of range");
      }
      if (len > this.limits.maxBodyBytes) {
        throw new HttpParseError("body-too-large", "Body exceeds limit");
      }
      cur.contentLength = len;
      if (len === 0) {
        this.phase = Phase.Done;
      } else {
        this.phase = Phase.BodyContentLength;
      }
      return;
    }

    // No framing headers present.
    if (
      this.limits.requireLengthForBodyMethods &&
      BODY_METHODS.has(cur.line.method)
    ) {
      // RFC 9110 §15.5.12: a server may demand a declared length for requests
      // that are expected to carry content.
      throw new HttpParseError(
        "length-required",
        `${cur.line.method} requires Content-Length or Transfer-Encoding`,
      );
    }
    // Otherwise the request has no body (length 0).
    this.phase = Phase.Done;
  }

  // ---- Fixed-length body -------------------------------------------------

  private parseFixedBody(): boolean {
    const cur = this.current!;
    const need = cur.contentLength - cur.bodyLength;
    if (need <= 0) {
      this.phase = Phase.Done;
      return true;
    }
    const have = this.queue.length;
    if (have === 0) return false;
    const take = Math.min(need, have);
    const chunk = this.queue.take(take);
    cur.bodyChunks.push(chunk);
    cur.bodyLength += take;
    if (cur.bodyLength >= cur.contentLength) {
      this.phase = Phase.Done;
      return true;
    }
    return false; // need more bytes
  }

  // ---- Chunked body ------------------------------------------------------

  private parseChunkedBody(): boolean {
    const cur = this.current!;
    for (;;) {
      switch (cur.chunkPhase) {
        case ChunkPhase.Size: {
          const crlf = this.queue.indexOfCRLF();
          if (crlf === -1) {
            if (this.queue.length > this.limits.maxHeaderBytes) {
              throw new HttpParseError("malformed", "Chunk size line too long");
            }
            return false;
          }
          const line = this.queue.takeLine(crlf);
          // A chunk-size may carry chunk extensions after a ';'. Ignore them.
          const sizePart = line.split(";", 1)[0]!.trim();
          if (!/^[0-9a-fA-F]+$/.test(sizePart)) {
            throw new HttpParseError("malformed", "Invalid chunk size");
          }
          const size = parseInt(sizePart, 16);
          if (!Number.isSafeInteger(size)) {
            throw new HttpParseError("malformed", "Chunk size out of range");
          }
          if (cur.bodyLength + size > this.limits.maxBodyBytes) {
            throw new HttpParseError("body-too-large", "Body exceeds limit");
          }
          if (size === 0) {
            cur.chunkPhase = ChunkPhase.Trailer;
          } else {
            cur.chunkRemaining = size;
            cur.chunkPhase = ChunkPhase.Data;
          }
          break;
        }
        case ChunkPhase.Data: {
          if (this.queue.length === 0) return false;
          const take = Math.min(cur.chunkRemaining, this.queue.length);
          const chunk = this.queue.take(take);
          cur.bodyChunks.push(chunk);
          cur.bodyLength += take;
          cur.chunkRemaining -= take;
          if (cur.chunkRemaining === 0) {
            cur.chunkPhase = ChunkPhase.DataCRLF;
          }
          break;
        }
        case ChunkPhase.DataCRLF: {
          if (this.queue.length < 2) return false;
          if (this.queue.at(0) !== CR || this.queue.at(1) !== LF) {
            throw new HttpParseError("malformed", "Missing CRLF after chunk data");
          }
          this.queue.advance(2);
          cur.chunkPhase = ChunkPhase.Size;
          break;
        }
        case ChunkPhase.Trailer: {
          // Consume trailer field lines until a terminating blank line.
          const crlf = this.queue.indexOfCRLF();
          if (crlf === -1) {
            if (this.queue.length > this.limits.maxHeaderBytes) {
              throw new HttpParseError("malformed", "Chunk trailer too long");
            }
            return false;
          }
          if (crlf === 0) {
            this.queue.advance(2);
            this.phase = Phase.Done;
            return true;
          }
          // We accept but discard trailer fields (none are mandatory here).
          this.queue.takeLine(crlf);
          break;
        }
      }
    }
  }

  // ---- Completion --------------------------------------------------------

  private finishRequest(): ParsedRequest {
    const cur = this.current!;
    const body =
      cur.bodyChunks.length === 0
        ? Buffer.alloc(0)
        : cur.bodyChunks.length === 1
          ? cur.bodyChunks[0]!
          : Buffer.concat(cur.bodyChunks, cur.bodyLength);

    const req: ParsedRequest = {
      line: cur.line,
      method: cur.line.method,
      path: cur.line.path,
      headers: cur.headers,
      body,
      keepAlive: cur.keepAlive,
    };

    // Reset for the next pipelined request on this connection.
    this.current = null;
    this.phase = Phase.RequestLine;
    return req;
  }
}

// ---- helpers -------------------------------------------------------------

/** Methods that conventionally carry a request body. */
const BODY_METHODS = new Set<string>(["POST", "PUT", "PATCH"]);

/** RFC 9110 token: 1*tchar. */
const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export function isToken(s: string): boolean {
  return TCHAR.test(s);
}

function parseHttpVersion(version: string): { major: number; minor: number } {
  const m = /^HTTP\/(\d+)\.(\d+)$/.exec(version);
  if (!m) {
    throw new HttpParseError("malformed", `Invalid HTTP version: ${version}`);
  }
  return { major: Number(m[1]), minor: Number(m[2]) };
}

/**
 * Percent-decode a path, leaving structure intact. Invalid escapes are left
 * literal rather than throwing — routing treats them as opaque segments.
 */
function decodePath(path: string): string {
  if (!path.includes("%")) return path;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}
