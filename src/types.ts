/**
 * Shared types for the mini-http server.
 *
 * Everything that crosses a module boundary is declared here so the parser,
 * connection, router, and response layers agree on a single vocabulary.
 */

/**
 * HTTP methods we recognise. We accept any token per RFC 9110 §9.1, but these
 * are the ones with first-class helpers / router support.
 */
export type HttpMethod =
  | "GET"
  | "HEAD"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "OPTIONS"
  | "TRACE"
  | "CONNECT"
  | (string & {});

/**
 * Case-insensitive, multi-value header bag.
 *
 * Internally headers are stored keyed by their lower-cased name. Each key maps
 * to the list of values seen, in order, so repeated headers (e.g. several
 * `Set-Cookie` lines) are preserved. The original casing of the first
 * occurrence is retained for round-tripping where it matters.
 */
export interface HeadersLike {
  /** Return the combined value for a header, or `undefined` if absent. */
  get(name: string): string | undefined;
  /** Return every value for a header in arrival order. */
  getAll(name: string): readonly string[];
  /** Whether the header is present at all. */
  has(name: string): boolean;
  /** Iterate `[name, value]` pairs (one entry per value). */
  entries(): IterableIterator<[string, string]>;
}

/**
 * Fully-parsed request line.
 */
export interface RequestLine {
  method: HttpMethod;
  /** Raw request target as received (origin-form path, possibly with query). */
  target: string;
  /** Path component of the target (everything before `?`). */
  path: string;
  /** Raw query string without the leading `?`, or empty string. */
  rawQuery: string;
  /** HTTP major version (always 1 for this server). */
  versionMajor: number;
  /** HTTP minor version (0 or 1). */
  versionMinor: number;
}

/**
 * A parsed request as handed to the application layer.
 */
export interface ParsedRequest {
  readonly line: RequestLine;
  readonly method: HttpMethod;
  readonly path: string;
  readonly headers: HeadersLike;
  /** Decoded body bytes (de-chunked if necessary). May be empty. */
  readonly body: Buffer;
  /** Whether the client signalled it wants to keep the connection alive. */
  readonly keepAlive: boolean;
}

/**
 * Categories of fatal parse error. Each maps to a specific HTTP status that the
 * connection layer emits before closing.
 */
export type ParseErrorKind =
  | "malformed" // 400
  | "length-required" // 411
  | "headers-too-large" // 431
  | "uri-too-long" // 414
  | "body-too-large" // 413
  | "unsupported-transfer-encoding" // 501
  | "version-not-supported"; // 505

export class HttpParseError extends Error {
  readonly kind: ParseErrorKind;
  readonly statusCode: number;
  constructor(kind: ParseErrorKind, message: string) {
    super(message);
    this.name = "HttpParseError";
    this.kind = kind;
    this.statusCode = STATUS_FOR_PARSE_ERROR[kind];
  }
}

export const STATUS_FOR_PARSE_ERROR: Record<ParseErrorKind, number> = {
  malformed: 400,
  "length-required": 411,
  "headers-too-large": 431,
  "uri-too-long": 414,
  "body-too-large": 413,
  "unsupported-transfer-encoding": 501,
  "version-not-supported": 505,
};

/**
 * Tunable parser / server limits. All sizes are in bytes.
 */
export interface ServerLimits {
  /** Max bytes for the request line (method + target + version). */
  maxRequestLineBytes: number;
  /** Max total bytes for all header lines combined. */
  maxHeaderBytes: number;
  /** Max number of individual header fields. */
  maxHeaderCount: number;
  /** Max decoded body size. */
  maxBodyBytes: number;
  /**
   * When true, a request whose method typically carries a body (POST/PUT/PATCH)
   * but supplies neither `Content-Length` nor `Transfer-Encoding` is rejected
   * with `411 Length Required` (RFC 9110 §15.5.12). Off by default so simple
   * bodyless POSTs still work.
   */
  requireLengthForBodyMethods: boolean;
}

export const DEFAULT_LIMITS: ServerLimits = {
  maxRequestLineBytes: 8 * 1024,
  maxHeaderBytes: 16 * 1024,
  maxHeaderCount: 100,
  maxBodyBytes: 8 * 1024 * 1024,
  requireLengthForBodyMethods: false,
};

/**
 * A monotonic clock abstraction so the idle-timeout logic is testable without
 * real timers. `now()` returns milliseconds; `setTimer`/`clearTimer` mirror the
 * Node timer API but can be faked.
 */
export interface Clock {
  now(): number;
  setTimer(fn: () => void, ms: number): TimerHandle;
  clearTimer(handle: TimerHandle): void;
}

export type TimerHandle = { readonly __brand: "TimerHandle" } & object;

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms) as unknown as TimerHandle,
  clearTimer: (handle) => clearTimeout(handle as unknown as NodeJS.Timeout),
};
