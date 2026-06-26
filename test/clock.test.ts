import { describe, it, expect, afterEach } from "vitest";
import net from "node:net";
import { HttpServer } from "../src/server.js";
import { Router } from "../src/router.js";
import type { Clock, TimerHandle } from "../src/types.js";

/**
 * A manually-advanced fake clock. Timers fire only when `tick()` crosses their
 * deadline, making idle-timeout behaviour deterministic.
 */
class FakeClock implements Clock {
  private current = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.current;
  }
  setTimer(fn: () => void, ms: number): TimerHandle {
    const id = this.seq++;
    this.timers.set(id, { at: this.current + ms, fn });
    return { id } as unknown as TimerHandle;
  }
  clearTimer(handle: TimerHandle): void {
    const id = (handle as unknown as { id: number }).id;
    this.timers.delete(id);
  }
  /** Advance time, firing any timers whose deadline is crossed. */
  tick(ms: number): void {
    this.current += ms;
    for (const [id, t] of [...this.timers]) {
      if (t.at <= this.current) {
        this.timers.delete(id);
        t.fn();
      }
    }
  }
}

let servers: HttpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

describe("idle timeout with injected clock", () => {
  it("does not close before the idle deadline, closes after", async () => {
    const clock = new FakeClock();
    const router = new Router();
    router.get("/", (_req, res) => res.text("ok"));
    const server = new HttpServer(router, { clock, idleTimeoutMs: 1000 });
    servers.push(server);
    const addr = await server.listen(0);

    const closed = await new Promise<boolean>((resolve, reject) => {
      const sock = net.connect(addr.port, "127.0.0.1");
      let gotResponse = false;
      sock.setEncoding("latin1");
      sock.on("connect", () => sock.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
      sock.on("data", () => {
        gotResponse = true;
        // Let the connection arm its idle timer (armed after pump() settles),
        // then advance below the deadline (should stay open), then across it.
        setTimeout(() => {
          clock.tick(500);
          expect(sock.destroyed).toBe(false);
          setTimeout(() => clock.tick(600), 30);
        }, 50);
      });
      sock.on("error", reject);
      sock.on("close", () => resolve(gotResponse));
      setTimeout(() => {
        sock.destroy();
        reject(new Error("socket did not close within wall-clock budget"));
      }, 4000);
    });

    expect(closed).toBe(true);
  });
});
