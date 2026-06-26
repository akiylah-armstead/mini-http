import { describe, it, expect } from "vitest";
import { Router, Request } from "../src/router.js";
import { ResponseWriter } from "../src/response.js";
import { Headers } from "../src/headers.js";
import type { ParsedRequest, HttpMethod } from "../src/types.js";

function fakeRequest(method: HttpMethod, target: string): ParsedRequest {
  const qIdx = target.indexOf("?");
  const path = qIdx === -1 ? target : target.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? "" : target.slice(qIdx + 1);
  return {
    line: { method, target, path, rawQuery, versionMajor: 1, versionMinor: 1 },
    method,
    path,
    headers: new Headers(),
    body: Buffer.alloc(0),
    keepAlive: true,
  };
}

describe("route matching", () => {
  it("matches static routes", () => {
    const r = new Router();
    r.get("/health", () => {});
    expect(r.resolve("GET", "/health").type).toBe("match");
    expect(r.resolve("GET", "/nope").type).toBe("not-found");
  });

  it("captures named params", () => {
    const r = new Router();
    r.get("/users/:id/posts/:postId", () => {});
    const res = r.resolve("GET", "/users/42/posts/abc");
    expect(res.type).toBe("match");
    if (res.type === "match") {
      expect(res.params).toEqual({ id: "42", postId: "abc" });
    }
  });

  it("captures wildcard tail", () => {
    const r = new Router();
    r.get("/static/*path", () => {});
    const res = r.resolve("GET", "/static/css/app.css");
    expect(res.type).toBe("match");
    if (res.type === "match") {
      expect(res.params.path).toBe("css/app.css");
    }
  });

  it("reports 405 with allowed methods", () => {
    const r = new Router();
    r.get("/x", () => {});
    r.post("/x", () => {});
    const res = r.resolve("DELETE", "/x");
    expect(res.type).toBe("method-not-allowed");
    if (res.type === "method-not-allowed") {
      expect(res.allow).toContain("GET");
      expect(res.allow).toContain("POST");
      expect(res.allow).toContain("HEAD"); // implied by GET
    }
  });

  it("routes HEAD to a GET handler", () => {
    const r = new Router();
    r.get("/page", () => {});
    expect(r.resolve("HEAD", "/page").type).toBe("match");
  });

  it("does not match differing segment counts", () => {
    const r = new Router();
    r.get("/a/:b", () => {});
    expect(r.resolve("GET", "/a/b/c").type).toBe("not-found");
  });
});

describe("middleware chain", () => {
  it("runs middleware in order around the handler", async () => {
    const r = new Router();
    const order: string[] = [];
    r.use(async (_req, _res, next) => {
      order.push("m1-before");
      await next();
      order.push("m1-after");
    });
    r.use(async (_req, _res, next) => {
      order.push("m2-before");
      await next();
      order.push("m2-after");
    });
    r.get("/", (_req, res) => {
      order.push("handler");
      res.text("ok");
    });

    const res = r.resolve("GET", "/");
    expect(res.type).toBe("match");
    if (res.type === "match") {
      const writer = new ResponseWriter();
      await r.dispatch(res.handler, new Request(fakeRequest("GET", "/"), {}), writer);
    }
    expect(order).toEqual([
      "m1-before",
      "m2-before",
      "handler",
      "m2-after",
      "m1-after",
    ]);
  });

  it("middleware can short-circuit by not calling next", async () => {
    const r = new Router();
    let handlerRan = false;
    r.use(async (_req, res, _next) => {
      res.status(401).text("nope");
      // intentionally do not call next()
    });
    r.get("/", (_req, _res) => {
      handlerRan = true;
    });
    const res = r.resolve("GET", "/");
    if (res.type === "match") {
      const writer = new ResponseWriter();
      await r.dispatch(res.handler, new Request(fakeRequest("GET", "/"), {}), writer);
      expect(writer.statusCodeValue).toBe(401);
    }
    expect(handlerRan).toBe(false);
  });
});

describe("Request helpers", () => {
  it("parses query params", () => {
    const req = new Request(fakeRequest("GET", "/s?q=hi&n=2"), {});
    expect(req.query.get("q")).toBe("hi");
    expect(req.query.get("n")).toBe("2");
  });

  it("parses JSON body", () => {
    const raw = fakeRequest("POST", "/");
    (raw as { body: Buffer }).body = Buffer.from('{"a":1}');
    const req = new Request(raw, {});
    expect(req.json<{ a: number }>().a).toBe(1);
  });
});
