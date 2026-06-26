import { describe, it, expect } from "vitest";
import { ResponseWriter, encodeChunk, reasonPhrase } from "../src/response.js";

function parseHead(buf: Buffer): { statusLine: string; headers: Record<string, string>; body: string } {
  const text = buf.toString("latin1");
  const sep = text.indexOf("\r\n\r\n");
  const head = text.slice(0, sep);
  const body = text.slice(sep + 4);
  const [statusLine, ...headerLines] = head.split("\r\n");
  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const i = line.indexOf(":");
    headers[line.slice(0, i).toLowerCase().trim()] = line.slice(i + 1).trim();
  }
  return { statusLine: statusLine!, headers, body };
}

describe("ResponseWriter", () => {
  it("serialises a JSON response with content-length", () => {
    const res = new ResponseWriter();
    res.status(200).json({ ok: true });
    const out = res.serialize({ keepAlive: true });
    const { statusLine, headers, body } = parseHead(out);
    expect(statusLine).toBe("HTTP/1.1 200 OK");
    expect(headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(headers["content-length"]).toBe(String(Buffer.byteLength(body)));
    expect(headers["connection"]).toBe("keep-alive");
    expect(JSON.parse(body)).toEqual({ ok: true });
  });

  it("emits Connection: close when not keep-alive", () => {
    const res = new ResponseWriter();
    res.text("bye");
    const { headers } = parseHead(res.serialize({ keepAlive: false }));
    expect(headers["connection"]).toBe("close");
  });

  it("omits body but keeps content-length for HEAD", () => {
    const res = new ResponseWriter();
    res.text("hello");
    const out = res.serialize({ keepAlive: true, omitBody: true });
    const { headers, body } = parseHead(out);
    expect(headers["content-length"]).toBe("5");
    expect(body).toBe("");
  });

  it("drops body and content-length for 204", () => {
    const res = new ResponseWriter();
    res.status(204).text("ignored");
    const { headers, body } = parseHead(res.serialize({ keepAlive: true }));
    expect(headers["content-length"]).toBeUndefined();
    expect(body).toBe("");
  });

  it("supports multi-value headers", () => {
    const res = new ResponseWriter();
    res.header("set-cookie", "a=1").header("set-cookie", "b=2").text("x");
    const text = res.serialize({ keepAlive: true }).toString("latin1");
    expect(text).toContain("set-cookie: a=1");
    expect(text).toContain("set-cookie: b=2");
  });
});

describe("chunk encoding", () => {
  it("encodes a data chunk", () => {
    expect(encodeChunk(Buffer.from("hello")).toString("latin1")).toBe("5\r\nhello\r\n");
  });
  it("encodes the terminating chunk", () => {
    expect(encodeChunk(Buffer.alloc(0)).toString("latin1")).toBe("0\r\n\r\n");
  });
});

describe("reasonPhrase", () => {
  it("knows common codes", () => {
    expect(reasonPhrase(404)).toBe("Not Found");
    expect(reasonPhrase(599)).toBe("Unknown");
  });
});
