# TASK.md — mini-http extension tasks

`mini-http` is a complete, working **HTTP/1.1 reference implementation** on raw
TCP sockets. All source compiles under `tsc --strict` and the full `vitest`
suite passes (`npm run build && npm test`).

This document frames the repo as a base for **extension tasks**.
Each task below is self-contained, has clear acceptance criteria, and should be
delivered with new passing tests and no regressions in the existing suite.

Before starting any task, get to green:

```bash
npm install
npm run build   # must be clean under strict TypeScript
npm test        # all existing tests must pass
```

---

## Task 1 — Automatic `OPTIONS` and a complete `405 Allow`

**Goal.** Make the server method-aware at the router level: respond to
`OPTIONS *`-style and per-resource `OPTIONS` requests automatically, and ensure
every `405 Method Not Allowed` carries an accurate `Allow` header.

**Scope.**
- When a path matches but the method does not, the response already returns
  `405`. Extend it so an `OPTIONS` request to a matched path returns `204` with
  an `Allow` header listing every method registered for that path (plus `HEAD`
  wherever `GET` exists, and `OPTIONS` itself).
- Add an opt-in `Router` flag (e.g. `autoOptions: true`) so the behaviour is
  explicit and existing handlers can override it.

**Acceptance criteria.**
- `OPTIONS /users/:id` on a path with `GET` + `DELETE` returns `204` and
  `Allow: DELETE, GET, HEAD, OPTIONS` (sorted, deduped).
- An explicitly registered `OPTIONS` handler still wins over the automatic one.
- A `405` response's `Allow` header matches the automatic `OPTIONS` set.
- New unit + integration tests cover both; existing tests stay green.

---

## Task 2 — Response compression (`gzip` / `deflate`)

**Goal.** Negotiate and apply response compression based on the request's
`Accept-Encoding`.

**Scope.**
- Parse `Accept-Encoding` (with q-values), pick `gzip` or `deflate` when
  offered, and compress the response body using `node:zlib`.
- Set `Content-Encoding`, recompute/replace `Content-Length` (or switch to
  chunked), and add `Vary: Accept-Encoding`.
- Provide it as middleware (`compression()`), so it composes with the existing
  middleware chain and can be scoped or disabled per route.
- Skip compression for already-encoded bodies, `204`/`304`, and below a
  configurable size threshold.

**Acceptance criteria.**
- A client sending `Accept-Encoding: gzip` receives `Content-Encoding: gzip`
  and a body that decompresses to the original.
- A client sending no `Accept-Encoding` receives the identity response
  unchanged.
- `Vary: Accept-Encoding` is present whenever compression is considered.
- Tests assert round-trip correctness for both `gzip` and `deflate` and the
  threshold/skip behaviour.

---

## Task 3 — `Expect: 100-continue` support

**Goal.** Implement the HTTP/1.1 `100-continue` handshake so clients can defer
sending large request bodies until the server signals readiness.

**Scope.**
- When a request arrives with `Expect: 100-continue` and a body is expected,
  the connection should emit an interim `HTTP/1.1 100 Continue\r\n\r\n` before
  reading the body — unless a handler/middleware decides to reject early (e.g.
  body too large, auth failure), in which case it sends the final response
  (e.g. `417`/`413`/`401`) and may close.
- The parser already separates header parsing from body parsing; wire an
  interim-response hook into the connection at the header/body boundary.

**Acceptance criteria.**
- A raw-socket test that sends headers with `Expect: 100-continue`, waits for
  the `100 Continue` interim line, then sends the body and receives the final
  `200`.
- A test where the server rejects before the body (final status sent, no
  `100 Continue`).
- Interaction with keep-alive and pipelining is preserved; existing tests stay
  green.

---

## Task 4 — Static-file handler with range requests

**Goal.** Add a `staticFiles(root)` handler that serves files from a directory,
with correct content types, conditional requests, and byte-range support.

**Scope.**
- Map the request path (using the existing `*path` wildcard) to a file under
  `root`, with path-traversal protection (no escaping `root`).
- Set `Content-Type` from the extension and a strong/weak `ETag` +
  `Last-Modified`; honour `If-None-Match` / `If-Modified-Since` with `304`.
- Support `Range: bytes=...` with `206 Partial Content`, `Content-Range`, and
  `Accept-Ranges: bytes`; return `416` for unsatisfiable ranges.
- Stream large files using the chunk-encoding helpers rather than buffering
  the whole file.

**Acceptance criteria.**
- `GET` of a known file returns `200`, correct `Content-Type`, and full bytes.
- A `Range: bytes=0-3` request returns `206` with the right 4 bytes and a
  correct `Content-Range`.
- An unsatisfiable range returns `416`.
- A path-traversal attempt (e.g. `../../etc/passwd`) is rejected (`403`/`404`),
  never serving a file outside `root`.
- Conditional requests return `304` when appropriate.
- Tests cover all of the above; existing suite stays green.

---

## Definition of done (all tasks)

- `npm run build` is clean under strict TypeScript.
- `npm test` passes, including new tests for the added behaviour.
- No server is left listening after the suite finishes (teardown closes them).
- New code is documented to the same standard as the existing modules and reuses
  the existing parser/response/router primitives rather than bypassing them.
