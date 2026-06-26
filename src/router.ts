/**
 * A small path-pattern router with middleware support.
 *
 * Patterns are slash-delimited and support:
 *   - static segments:           /users/list
 *   - named params:              /users/:id        -> params.id
 *   - wildcard tail (catch-all): /static/*path      -> params.path = "a/b/c"
 *
 * Routing is exact on the number of segments unless a wildcard tail is present.
 * The first matching route (in registration order) wins. If a path matches but
 * the method does not, the router reports the set of allowed methods so the
 * caller can emit a `405` with an `Allow` header.
 */

import { Headers } from "./headers.js";
import { ResponseWriter } from "./response.js";
import type { HttpMethod, ParsedRequest } from "./types.js";

/** Request object handed to handlers. Wraps the parsed request with helpers. */
export class Request {
  readonly raw: ParsedRequest;
  readonly method: HttpMethod;
  readonly path: string;
  readonly headers: Headers;
  readonly params: Readonly<Record<string, string>>;
  private queryCache: URLSearchParams | null = null;

  constructor(raw: ParsedRequest, params: Record<string, string>) {
    this.raw = raw;
    this.method = raw.method;
    this.path = raw.path;
    this.headers = raw.headers as Headers;
    this.params = params;
  }

  /** Lazily-parsed query string. */
  get query(): URLSearchParams {
    if (this.queryCache === null) {
      this.queryCache = new URLSearchParams(this.raw.line.rawQuery);
    }
    return this.queryCache;
  }

  /** Raw body bytes. */
  get body(): Buffer {
    return this.raw.body;
  }

  /** Body decoded as UTF-8 text. */
  text(): string {
    return this.raw.body.toString("utf8");
  }

  /** Body parsed as JSON. Throws if invalid. */
  json<T = unknown>(): T {
    return JSON.parse(this.raw.body.toString("utf8")) as T;
  }
}

export type Handler = (req: Request, res: ResponseWriter) => void | Promise<void>;

/**
 * Middleware receives `next`; it may run logic before/after and must call
 * `next()` to continue the chain (or skip it to short-circuit).
 */
export type Middleware = (
  req: Request,
  res: ResponseWriter,
  next: () => Promise<void>,
) => void | Promise<void>;

interface CompiledRoute {
  method: HttpMethod;
  segments: Segment[];
  hasWildcard: boolean;
  handler: Handler;
}

type Segment =
  | { kind: "static"; value: string }
  | { kind: "param"; name: string }
  | { kind: "wildcard"; name: string };

export interface MatchResult {
  handler: Handler;
  params: Record<string, string>;
}

/** Outcome of resolving a request against the route table. */
export type RouteResolution =
  | { type: "match"; handler: Handler; params: Record<string, string> }
  | { type: "method-not-allowed"; allow: HttpMethod[] }
  | { type: "not-found" };

export class Router {
  private readonly routes: CompiledRoute[] = [];
  private readonly middleware: Middleware[] = [];

  /** Register a middleware that runs for every request, in registration order. */
  use(mw: Middleware): this {
    this.middleware.push(mw);
    return this;
  }

  add(method: HttpMethod, pattern: string, handler: Handler): this {
    this.routes.push({
      method: method.toUpperCase(),
      segments: compilePattern(pattern),
      hasWildcard: pattern.includes("*"),
      handler,
    });
    return this;
  }

  get(pattern: string, handler: Handler): this {
    return this.add("GET", pattern, handler);
  }
  post(pattern: string, handler: Handler): this {
    return this.add("POST", pattern, handler);
  }
  put(pattern: string, handler: Handler): this {
    return this.add("PUT", pattern, handler);
  }
  patch(pattern: string, handler: Handler): this {
    return this.add("PATCH", pattern, handler);
  }
  delete(pattern: string, handler: Handler): this {
    return this.add("DELETE", pattern, handler);
  }
  head(pattern: string, handler: Handler): this {
    return this.add("HEAD", pattern, handler);
  }
  options(pattern: string, handler: Handler): this {
    return this.add("OPTIONS", pattern, handler);
  }

  get middlewareChain(): readonly Middleware[] {
    return this.middleware;
  }

  /**
   * Resolve a method+path against the table. Distinguishes "no path match" from
   * "path matched but wrong method" so the server can emit 404 vs 405.
   */
  resolve(method: HttpMethod, path: string): RouteResolution {
    const reqSegments = splitPath(path);
    const allow = new Set<HttpMethod>();
    let pathMatched = false;

    for (const route of this.routes) {
      const params = matchSegments(route.segments, reqSegments, route.hasWildcard);
      if (params === null) continue;
      pathMatched = true;
      allow.add(route.method);
      if (route.method === method) {
        return { type: "match", handler: route.handler, params };
      }
      // HEAD implicitly satisfied by a GET route (server emits bodyless GET).
      if (method === "HEAD" && route.method === "GET") {
        return { type: "match", handler: route.handler, params };
      }
    }

    if (pathMatched) {
      // HEAD allowed wherever GET is.
      if (allow.has("GET")) allow.add("HEAD");
      return { type: "method-not-allowed", allow: [...allow].sort() };
    }
    return { type: "not-found" };
  }

  /**
   * Run the middleware chain then the handler. Errors propagate to the caller,
   * which maps them to a 500.
   */
  async dispatch(handler: Handler, req: Request, res: ResponseWriter): Promise<void> {
    let index = -1;
    const chain = this.middleware;
    const run = async (i: number): Promise<void> => {
      if (i <= index) {
        throw new Error("next() called multiple times");
      }
      index = i;
      if (i < chain.length) {
        const mw = chain[i]!;
        await mw(req, res, () => run(i + 1));
      } else {
        await handler(req, res);
      }
    };
    await run(0);
  }
}

// ---- pattern compilation / matching --------------------------------------

function compilePattern(pattern: string): Segment[] {
  const parts = splitPath(pattern);
  const segments: Segment[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.startsWith(":")) {
      segments.push({ kind: "param", name: part.slice(1) });
    } else if (part.startsWith("*")) {
      if (i !== parts.length - 1) {
        throw new Error(`Wildcard segment must be last: ${pattern}`);
      }
      segments.push({ kind: "wildcard", name: part.slice(1) || "wildcard" });
    } else {
      segments.push({ kind: "static", value: part });
    }
  }
  return segments;
}

/** Split a path into non-empty segments. "/" -> []. */
function splitPath(path: string): string[] {
  return path.split("/").filter((s) => s.length > 0);
}

/**
 * Try to match compiled `segments` against the request `parts`. Returns the
 * captured params on success, or `null` if no match.
 */
function matchSegments(
  segments: Segment[],
  parts: string[],
  hasWildcard: boolean,
): Record<string, string> | null {
  if (!hasWildcard && segments.length !== parts.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.kind === "wildcard") {
      // Capture the remaining path (may be empty).
      params[seg.name] = parts.slice(i).join("/");
      return params;
    }
    const part = parts[i];
    if (part === undefined) return null;
    if (seg.kind === "static") {
      if (seg.value !== part) return null;
    } else {
      params[seg.name] = part;
    }
  }
  // No wildcard consumed: lengths must have matched exactly (guarded above).
  return params;
}
