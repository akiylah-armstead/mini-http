/**
 * mini-http — an HTTP/1.1 server built from scratch on raw TCP sockets.
 *
 * Public entry point. Re-exports the types and classes an application needs to
 * define routes and run a server.
 *
 * @example
 * ```ts
 * import { HttpServer, Router } from "mini-http";
 *
 * const router = new Router();
 * router.get("/hello/:name", (req, res) => {
 *   res.json({ hello: req.params.name });
 * });
 *
 * const server = new HttpServer(router);
 * const { port } = await server.listen(3000);
 * console.log(`listening on ${port}`);
 * ```
 */

export { HttpServer, createServer } from "./server.js";
export type { HttpServerOptions, ListenAddress } from "./server.js";
export { Router, Request } from "./router.js";
export type {
  Handler,
  Middleware,
  RouteResolution,
  MatchResult,
} from "./router.js";
export { ResponseWriter, reasonPhrase, encodeChunk } from "./response.js";
export type { StreamSink, StreamProducer } from "./response.js";
export { Headers } from "./headers.js";
export { RequestParser, isToken } from "./parser.js";
export {
  DEFAULT_LIMITS,
  HttpParseError,
  systemClock,
  STATUS_FOR_PARSE_ERROR,
} from "./types.js";
export type {
  HttpMethod,
  HeadersLike,
  ParsedRequest,
  RequestLine,
  ParseErrorKind,
  ServerLimits,
  Clock,
  TimerHandle,
} from "./types.js";
