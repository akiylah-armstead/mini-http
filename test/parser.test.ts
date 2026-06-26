import { describe, it, expect } from "vitest";
import { RequestParser } from "../src/parser.js";
import { HttpParseError } from "../src/types.js";
import { DEFAULT_LIMITS, type ServerLimits } from "../src/types.js";

function makeParser(overrides: Partial<ServerLimits> = {}): RequestParser {
  return new RequestParser({ ...DEFAULT_LIMITS, ...overrides });
}

/** Feed a full message and collect all requests parsed in one go. */
function parseAll(parser: RequestParser, data: Buffer | string) {
  parser.push(typeof data === "string" ? Buffer.from(data, "latin1") : data);
  const out = [];
  let r;
  while ((r = parser.next()) !== null) out.push(r);
  return out;
}

/**
 * Feed the message one byte at a time. After each byte, `next()` must either
 * return null (need more) or a complete request. This exercises every possible
 * suspend/resume boundary.
 */
function parseByteByByte(data: string) {
  const parser = makeParser();
  const bytes = Buffer.from(data, "latin1");
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    parser.push(bytes.subarray(i, i + 1));
    let r;
    while ((r = parser.next()) !== null) out.push(r);
  }
  return out;
}

describe("request line", () => {
  it("parses a simple GET", () => {
    const reqs = parseAll(makeParser(), "GET /foo HTTP/1.1\r\nHost: x\r\n\r\n");
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.method).toBe("GET");
    expect(reqs[0]!.path).toBe("/foo");
    expect(reqs[0]!.line.versionMinor).toBe(1);
    expect(reqs[0]!.keepAlive).toBe(true);
  });

  it("splits path and query", () => {
    const [r] = parseAll(makeParser(), "GET /a/b?x=1&y=2 HTTP/1.1\r\n\r\n");
    expect(r!.path).toBe("/a/b");
    expect(r!.line.rawQuery).toBe("x=1&y=2");
  });

  it("percent-decodes the path", () => {
    const [r] = parseAll(makeParser(), "GET /a%20b/c HTTP/1.1\r\n\r\n");
    expect(r!.path).toBe("/a b/c");
  });

  it("defaults HTTP/1.0 to close", () => {
    const [r] = parseAll(makeParser(), "GET / HTTP/1.0\r\n\r\n");
    expect(r!.keepAlive).toBe(false);
  });

  it("rejects malformed request line", () => {
    expect(() => parseAll(makeParser(), "GET /foo\r\n\r\n")).toThrow(HttpParseError);
  });

  it("rejects unsupported HTTP version", () => {
    try {
      parseAll(makeParser(), "GET / HTTP/2.0\r\n\r\n");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(HttpParseError);
      expect((e as HttpParseError).statusCode).toBe(505);
    }
  });

  it("ignores a leading blank line before the request", () => {
    const [r] = parseAll(makeParser(), "\r\nGET / HTTP/1.1\r\n\r\n");
    expect(r!.method).toBe("GET");
  });
});

describe("headers", () => {
  it("is case-insensitive and trims OWS", () => {
    const [r] = parseAll(
      makeParser(),
      "GET / HTTP/1.1\r\nContent-Type:   text/plain   \r\n\r\n",
    );
    expect(r!.headers.get("content-type")).toBe("text/plain");
    expect(r!.headers.get("CONTENT-TYPE")).toBe("text/plain");
  });

  it("folds repeated headers with comma", () => {
    const [r] = parseAll(
      makeParser(),
      "GET / HTTP/1.1\r\nX-Tag: a\r\nX-Tag: b\r\n\r\n",
    );
    expect(r!.headers.get("x-tag")).toBe("a, b");
    expect(r!.headers.getAll("x-tag")).toEqual(["a", "b"]);
  });

  it("honours Connection: close", () => {
    const [r] = parseAll(
      makeParser(),
      "GET / HTTP/1.1\r\nConnection: close\r\n\r\n",
    );
    expect(r!.keepAlive).toBe(false);
  });

  it("rejects obsolete line folding", () => {
    expect(() =>
      parseAll(makeParser(), "GET / HTTP/1.1\r\nX: a\r\n  continued\r\n\r\n"),
    ).toThrow(HttpParseError);
  });

  it("rejects a header with no name", () => {
    expect(() => parseAll(makeParser(), "GET / HTTP/1.1\r\n: v\r\n\r\n")).toThrow(
      HttpParseError,
    );
  });

  it("enforces header count limit (431)", () => {
    let msg = "GET / HTTP/1.1\r\n";
    for (let i = 0; i < 5; i++) msg += `X-${i}: v\r\n`;
    msg += "\r\n";
    try {
      parseAll(makeParser({ maxHeaderCount: 3 }), msg);
      expect.unreachable();
    } catch (e) {
      expect((e as HttpParseError).statusCode).toBe(431);
    }
  });
});

describe("content-length body", () => {
  it("collects an exact-length body", () => {
    const [r] = parseAll(
      makeParser(),
      "POST /x HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello",
    );
    expect(r!.body.toString()).toBe("hello");
  });

  it("rejects conflicting Content-Length values", () => {
    expect(() =>
      parseAll(
        makeParser(),
        "POST / HTTP/1.1\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\nhello",
      ),
    ).toThrow(HttpParseError);
  });

  it("rejects non-numeric Content-Length", () => {
    expect(() =>
      parseAll(makeParser(), "POST / HTTP/1.1\r\nContent-Length: abc\r\n\r\n"),
    ).toThrow(HttpParseError);
  });

  it("enforces max body size (413)", () => {
    try {
      parseAll(
        makeParser({ maxBodyBytes: 3 }),
        "POST / HTTP/1.1\r\nContent-Length: 10\r\n\r\n0123456789",
      );
      expect.unreachable();
    } catch (e) {
      expect((e as HttpParseError).statusCode).toBe(413);
    }
  });

  it("optionally requires a length on body methods (411)", () => {
    try {
      parseAll(
        makeParser({ requireLengthForBodyMethods: true }),
        "POST /x HTTP/1.1\r\nHost: y\r\n\r\n",
      );
      expect.unreachable();
    } catch (e) {
      expect((e as HttpParseError).statusCode).toBe(411);
    }
  });

  it("still allows bodyless GET when length is required", () => {
    const [r] = parseAll(
      makeParser({ requireLengthForBodyMethods: true }),
      "GET / HTTP/1.1\r\nHost: y\r\n\r\n",
    );
    expect(r!.method).toBe("GET");
  });

  it("handles a body split across reads", () => {
    const parser = makeParser();
    parser.push(Buffer.from("POST / HTTP/1.1\r\nContent-Length: 11\r\n\r\nhel"));
    expect(parser.next()).toBeNull();
    parser.push(Buffer.from("lo wor"));
    expect(parser.next()).toBeNull();
    parser.push(Buffer.from("ld"));
    const r = parser.next();
    expect(r!.body.toString()).toBe("hello world");
  });
});

describe("chunked body", () => {
  it("decodes a chunked body", () => {
    const msg =
      "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n" +
      "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
    const [r] = parseAll(makeParser(), msg);
    expect(r!.body.toString()).toBe("hello world");
  });

  it("ignores chunk extensions", () => {
    const msg =
      "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n" +
      "5;foo=bar\r\nhello\r\n0\r\n\r\n";
    const [r] = parseAll(makeParser(), msg);
    expect(r!.body.toString()).toBe("hello");
  });

  it("accepts trailer fields and discards them", () => {
    const msg =
      "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n" +
      "3\r\nabc\r\n0\r\nX-Checksum: deadbeef\r\n\r\n";
    const [r] = parseAll(makeParser(), msg);
    expect(r!.body.toString()).toBe("abc");
  });

  it("rejects both Transfer-Encoding and Content-Length", () => {
    expect(() =>
      parseAll(
        makeParser(),
        "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 3\r\n\r\n0\r\n\r\n",
      ),
    ).toThrow(HttpParseError);
  });

  it("rejects an unsupported transfer coding (501)", () => {
    try {
      parseAll(
        makeParser(),
        "POST / HTTP/1.1\r\nTransfer-Encoding: gzip\r\n\r\n0\r\n\r\n",
      );
      expect.unreachable();
    } catch (e) {
      expect((e as HttpParseError).statusCode).toBe(501);
    }
  });

  it("rejects an invalid chunk size", () => {
    expect(() =>
      parseAll(
        makeParser(),
        "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nXYZ\r\n",
      ),
    ).toThrow(HttpParseError);
  });
});

describe("pipelining", () => {
  it("parses two requests in one buffer", () => {
    const reqs = parseAll(
      makeParser(),
      "GET /a HTTP/1.1\r\n\r\nGET /b HTTP/1.1\r\n\r\n",
    );
    expect(reqs.map((r) => r.path)).toEqual(["/a", "/b"]);
  });

  it("parses a pipelined POST followed by GET", () => {
    const reqs = parseAll(
      makeParser(),
      "POST /a HTTP/1.1\r\nContent-Length: 3\r\n\r\nabcGET /b HTTP/1.1\r\n\r\n",
    );
    expect(reqs).toHaveLength(2);
    expect(reqs[0]!.body.toString()).toBe("abc");
    expect(reqs[1]!.path).toBe("/b");
  });
});

describe("adversarial byte-by-byte splitting", () => {
  const cases: Array<[string, string]> = [
    ["simple GET", "GET /foo HTTP/1.1\r\nHost: x\r\n\r\n"],
    [
      "content-length POST",
      "POST /x HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello",
    ],
    [
      "chunked POST",
      "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
    ],
    [
      "two pipelined",
      "GET /a HTTP/1.1\r\n\r\nGET /b HTTP/1.1\r\n\r\n",
    ],
  ];

  for (const [name, msg] of cases) {
    it(`reconstructs "${name}" fed one byte at a time`, () => {
      const reqs = parseByteByByte(msg);
      expect(reqs.length).toBeGreaterThanOrEqual(1);
      // The reconstructed first request must have a method.
      expect(reqs[0]!.method).toMatch(/GET|POST/);
    });
  }

  it("byte-by-byte chunked body equals direct parse", () => {
    const msg =
      "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n";
    const slow = parseByteByByte(msg);
    expect(slow).toHaveLength(1);
    expect(slow[0]!.body.toString()).toBe("abcdef");
  });
});
