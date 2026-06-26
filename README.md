# mini-http

A small, correct **HTTP/1.1 server built from scratch on top of raw TCP sockets**
(Node's `net` module). No use of Node's built-in `http` module for the server —
the request parser, response writer, connection management, and routing are all
implemented here. Written in strict TypeScript.

This is a reference implementation: the focus is on a clean, well-documented
HTTP/1.1 message pipeline (parser state machine → router → response writer) that
is robust to the realities of TCP — partial reads, packet boundaries splitting
tokens, and pipelined requests on a single connection.

## Features

- **Incremental request parser** (`src/parser.ts`) — a byte-fed state machine
  that tolerates being suspended mid-token and resumed when more bytes arrive:
  - request line (method, target, version) with path/query splitting and
    percent-decoding;
  - case-insensitive, multi-value headers with OWS trimming;
  - body framing for both `Content-Length` and `Transfer-Encoding: chunked`
    (including chunk extensions and trailer fields);
  - request **pipelining** — leftover bytes after one request feed the next.
- **Response writer** (`src/response.ts`) — status line, multi-value headers,
  `Content-Length` framing, automatic `Date` and `Connection` headers, and
  bodyless-status handling (204/304/HEAD). Handlers can also stream a body via
  `res.stream(sink => …)`, which the connection emits as
  `Transfer-Encoding: chunked`.
- **Persistent connections** (`src/connection.ts`) — HTTP/1.1 keep-alive by
  default, `Connection: close` handling, in-order request processing, and a
  configurable **idle timeout** driven by an **injectable clock** (testable
  without real timers).
- **Router** (`src/router.ts`) — method + path patterns with named params
  (`/users/:id`) and a wildcard tail (`/static/*path`), an async middleware
  chain, and `Request` helpers (`query`, `text()`, `json()`).
- **Correct error responses** — `400` (malformed), `404`, `405` (with `Allow`),
  `411`, `413`, `414`, `431`, `501`, `505` — mapped from typed parse errors.
- **Limits** — max request-line size, max header bytes, max header count, max
  body size, all configurable.
- **Graceful shutdown** (`src/server.ts`) — stop accepting, drain in-flight
  requests, then force-close stragglers after a grace period.

## Supported HTTP/1.1 subset

| Area | Supported |
|------|-----------|
| Methods | Any RFC 9110 token; router helpers for GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS |
| Versions | HTTP/1.1 (keep-alive default), HTTP/1.0 (close default); HTTP/2+ rejected with 505 |
| Request body | `Content-Length`, `Transfer-Encoding: chunked` (extensions + trailers) |
| Response body | `Content-Length`; chunk-encoding helpers for streaming |
| Connections | keep-alive, `Connection: close`, idle timeout, pipelining |
| Not implemented | TLS, `100-continue`, response compression, `Upgrade`/WebSocket, range requests (see `TASK.md`) |

## Architecture

```
            +-------------------+
  TCP bytes |  net.Server       |   accept loop, lifecycle  (server.ts)
  ───────►  |  (src/server.ts)  |
            +---------+---------+
                      │ one Connection per socket
                      ▼
            +-------------------+
            |  Connection       |   keep-alive, idle timer, pipelining
            |  (connection.ts)  |   serialises request → response, in order
            +---------+---------+
                      │ push(bytes) / next()
                      ▼
            +-------------------+
            |  RequestParser    |   incremental state machine (parser.ts)
            |  (parser.ts)      |   RequestLine → Headers → Body(CL|chunked)
            +---------+---------+
                      │ ParsedRequest
                      ▼
            +-------------------+      +-------------------+
            |  Router           |─────►|  Handler + MW     |
            |  (router.ts)      |      |  chain            |
            +---------+---------+      +---------+---------+
                      │ writes via                │
                      ▼                           ▼
            +-------------------------------------------+
            |  ResponseWriter (response.ts) → wire bytes |
            +-------------------------------------------+
```

The parser never assumes a chunk equals a message: it consumes bytes from an
internal queue, returns `null` when it needs more, and yields one
`ParsedRequest` at a time so a single TCP segment carrying several pipelined
requests is handled correctly.

## Usage

```ts
import { HttpServer, Router, type Middleware } from "mini-http";

const logger: Middleware = async (req, _res, next) => {
  const start = Date.now();
  await next();
  console.log(`${req.method} ${req.path} (${Date.now() - start}ms)`);
};

const router = new Router();
router.use(logger);

router.get("/hello/:name", (req, res) => {
  res.json({ hello: req.params.name, q: req.query.get("q") });
});

router.post("/echo", (req, res) => {
  res.status(201).json({ received: req.text(), bytes: req.body.length });
});

router.get("/static/*path", (req, res) => {
  res.text(`you asked for ${req.params.path}`);
});

// Stream a chunked response:
router.get("/feed", (_req, res) => {
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.stream(async (sink) => {
    for (let i = 0; i < 3; i++) sink.write(`tick ${i}\n`);
    sink.end();
  });
});

const server = new HttpServer(router, { idleTimeoutMs: 30_000 });
const { port } = await server.listen(3000); // 0 for an ephemeral port
console.log(`listening on http://127.0.0.1:${port}`);

// later, on SIGINT:
await server.close(); // graceful drain
```

Run the bundled example:

```bash
npm run build
node dist/example.js
# then: curl http://127.0.0.1:3000/hello/world?greet=hi
```

## Install / build / test

```bash
npm install
npm run build      # tsc, strict mode, emits to dist/
npm test           # vitest run — unit + integration suites
npm run example    # start the demo server on :3000
```

Requirements: Node ≥ 22, npm ≥ 10.

## Tests

Two layers (`test/`):

- **Unit** — the parser is fed byte chunks at adversarial split points (header
  split mid-line, body split across reads, chunked encoding across reads,
  pipelined requests, byte-by-byte feeding); router matching/params/405;
  response serialisation; idle timeout via an injected fake clock.
- **Integration** — a server bound to an ephemeral port, hit with real clients
  (`fetch` and raw `net` sockets) asserting routing, params, query, keep-alive
  reuse, chunked request + response, HEAD, error codes on the wire, and
  graceful shutdown. All servers are closed in teardown so the suite exits
  cleanly.

## References

- RFC 9112 — HTTP/1.1 message syntax and routing (supersedes RFC 7230)
- RFC 9110 — HTTP semantics (methods, status codes, header fields)
- RFC 7230 — HTTP/1.1 message syntax (historical; still widely cited)

## License

MIT
