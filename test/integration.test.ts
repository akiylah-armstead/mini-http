import { describe, it, expect, beforeAll, afterAll } from "vitest";
import net from "node:net";
import { HttpServer } from "../src/server.js";
import { Router } from "../src/router.js";

let server: HttpServer;
let base: string;

beforeAll(async () => {
  const router = new Router();
  router.use(async (req, res, next) => {
    res.setHeader("x-powered-by", "mini-http");
    await next();
    void req;
  });
  router.get("/hello/:name", (req, res) => {
    res.json({ hello: req.params.name });
  });
  router.get("/q", (req, res) => {
    res.json({ q: req.query.get("q") });
  });
  router.post("/echo", (req, res) => {
    res.status(201).json({ body: req.text(), len: req.body.length });
  });
  router.put("/only-put", (_req, res) => res.text("put-ok"));
  router.get("/static/*path", (req, res) => res.text(req.params.path ?? ""));
  router.get("/boom", () => {
    throw new Error("kaboom");
  });
  router.get("/big-header-check", (_req, res) => res.text("ok"));
  router.get("/stream", (_req, res) => {
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.stream(async (sink) => {
      for (const part of ["alpha-", "beta-", "gamma"]) {
        sink.write(part);
        await new Promise((r) => setTimeout(r, 5));
      }
      sink.end();
    });
  });

  server = new HttpServer(router, { idleTimeoutMs: 500 });
  const addr = await server.listen(0);
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await server.close();
});

/** Minimal raw-socket request/response helper for tests that need wire control. */
function rawRequest(
  port: number,
  payload: string,
  opts: { waitMs?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let data = "";
    sock.setEncoding("latin1");
    sock.on("connect", () => sock.write(payload));
    sock.on("data", (d) => {
      data += d;
    });
    sock.on("error", reject);
    sock.on("close", () => resolve(data));
    if (opts.waitMs) {
      setTimeout(() => sock.end(), opts.waitMs);
    }
  });
}

describe("routing and params", () => {
  it("returns JSON with a path param", async () => {
    const res = await fetch(`${base}/hello/world`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-powered-by")).toBe("mini-http");
    expect(await res.json()).toEqual({ hello: "world" });
  });

  it("parses query strings", async () => {
    const res = await fetch(`${base}/q?q=banana`);
    expect(await res.json()).toEqual({ q: "banana" });
  });

  it("captures wildcard tail", async () => {
    const res = await fetch(`${base}/static/a/b/c.txt`);
    expect(await res.text()).toBe("a/b/c.txt");
  });

  it("404s unknown routes", async () => {
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
  });

  it("405s with Allow header on wrong method", async () => {
    const res = await fetch(`${base}/only-put`, { method: "GET" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toContain("PUT");
  });

  it("500s when a handler throws", async () => {
    const res = await fetch(`${base}/boom`);
    expect(res.status).toBe(500);
  });
});

describe("request bodies", () => {
  it("echoes a Content-Length body", async () => {
    const res = await fetch(`${base}/echo`, { method: "POST", body: "ping" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ body: "ping", len: 4 });
  });

  it("accepts a chunked request body", async () => {
    // Node fetch sends a ReadableStream body as Transfer-Encoding: chunked.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("chunk-"));
        controller.enqueue(new TextEncoder().encode("data"));
        controller.close();
      },
    });
    const res = await fetch(`${base}/echo`, {
      method: "POST",
      body: stream,
      // @ts-expect-error duplex is required by Node for streaming bodies
      duplex: "half",
    });
    expect(await res.json()).toEqual({ body: "chunk-data", len: 10 });
  });
});

describe("chunked streaming response", () => {
  it("streams a body via Transfer-Encoding: chunked", async () => {
    const res = await fetch(`${base}/stream`);
    expect(res.status).toBe(200);
    // Node's fetch transparently de-chunks; assert the reassembled body.
    expect(await res.text()).toBe("alpha-beta-gamma");
  });

  it("emits chunked framing on the wire", async () => {
    const addr = server.address;
    const raw = await rawRequest(
      addr.port,
      "GET /stream HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
    );
    expect(raw.toLowerCase()).toContain("transfer-encoding: chunked");
    expect(raw).toContain("0\r\n\r\n"); // terminating chunk
  });
});

describe("HEAD requests", () => {
  it("returns headers without a body", async () => {
    const res = await fetch(`${base}/hello/x`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBeTruthy();
    expect(await res.text()).toBe("");
  });
});

describe("keep-alive", () => {
  it("reuses one TCP connection for two pipelined requests", async () => {
    const addr = server.address;
    const payload =
      "GET /hello/a HTTP/1.1\r\nHost: x\r\n\r\n" +
      "GET /hello/b HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    const raw = await rawRequest(addr.port, payload);
    // Two complete responses on the same socket.
    const responses = raw.split("HTTP/1.1 ").filter((s) => s.length > 0);
    expect(responses.length).toBe(2);
    expect(raw).toContain('{"hello":"a"}');
    expect(raw).toContain('{"hello":"b"}');
    // First kept alive, last closed (header names are emitted lower-cased).
    expect(raw.toLowerCase()).toContain("connection: keep-alive");
    expect(raw.toLowerCase()).toContain("connection: close");
  });

  it("closes idle keep-alive connection after timeout", async () => {
    const addr = server.address;
    // Send one request, keep socket open, expect server to close it (idle 500ms).
    const start = Date.now();
    const raw = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(addr.port, "127.0.0.1");
      let data = "";
      sock.setEncoding("latin1");
      sock.on("connect", () =>
        sock.write("GET /hello/idle HTTP/1.1\r\nHost: x\r\n\r\n"),
      );
      sock.on("data", (d) => {
        data += d;
      });
      sock.on("error", reject);
      sock.on("close", () => resolve(data));
    });
    expect(raw).toContain('{"hello":"idle"}');
    // Server should have closed within a few seconds of the 500ms idle timer.
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe("pipelining with a trailing malformed request", () => {
  it("serves the first request then 400s and closes on the malformed second", async () => {
    const addr = server.address;
    const payload =
      "GET /hello/first HTTP/1.1\r\nHost: x\r\n\r\n" + // valid
      "GET /broken\r\n\r\n"; // malformed request line
    const raw = await rawRequest(addr.port, payload);
    expect(raw).toContain('{"hello":"first"}'); // first served
    expect(raw).toContain("HTTP/1.1 400"); // second rejected
  });
});

describe("error responses on the wire", () => {
  it("400 on a malformed request line", async () => {
    const addr = server.address;
    const raw = await rawRequest(addr.port, "GET /foo\r\n\r\n");
    expect(raw).toContain("HTTP/1.1 400");
  });

  it("431 when headers exceed the limit", async () => {
    // Spin up a tiny-limit server just for this.
    const tiny = new HttpServer(new Router(), {
      limits: { maxHeaderBytes: 64 },
      idleTimeoutMs: 500,
    });
    const addr = await tiny.listen(0);
    let big = "GET / HTTP/1.1\r\n";
    for (let i = 0; i < 20; i++) big += `X-Pad-${i}: aaaaaaaaaa\r\n`;
    big += "\r\n";
    const raw = await rawRequest(addr.port, big);
    expect(raw).toContain("HTTP/1.1 431");
    await tiny.close();
  });
});

describe("graceful shutdown", () => {
  it("stops accepting and drains, then refuses new connections", async () => {
    const router = new Router();
    router.get("/slow", async (_req, res) => {
      await new Promise((r) => setTimeout(r, 100));
      res.text("done");
    });
    const s = new HttpServer(router, { idleTimeoutMs: 1000 });
    const addr = await s.listen(0);

    // Fire an in-flight request, then close while it runs.
    const inflight = fetch(`http://127.0.0.1:${addr.port}/slow`);
    await new Promise((r) => setTimeout(r, 20));
    const closing = s.close();

    const res = await inflight;
    expect(await res.text()).toBe("done"); // in-flight request completed
    await closing;
    expect(s.isListening).toBe(false);

    // New connection should now be refused.
    await expect(
      fetch(`http://127.0.0.1:${addr.port}/slow`),
    ).rejects.toBeTruthy();
  });
});
