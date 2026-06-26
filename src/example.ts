/**
 * Runnable example. `npm run example` starts a server on port 3000.
 *
 * Demonstrates routing, params, query parsing, middleware, JSON bodies, and
 * graceful shutdown on SIGINT.
 */

import { HttpServer, Router, type Middleware } from "./index.js";

const logger: Middleware = async (req, _res, next) => {
  const start = Date.now();
  await next();
  // eslint-disable-next-line no-console
  console.log(`${req.method} ${req.path} (${Date.now() - start}ms)`);
};

const router = new Router();
router.use(logger);

router.get("/", (_req, res) => {
  res.text("mini-http is running. Try GET /hello/world");
});

router.get("/hello/:name", (req, res) => {
  res.json({ hello: req.params.name, query: Object.fromEntries(req.query) });
});

router.post("/echo", (req, res) => {
  res.status(201).json({ youSent: req.text(), bytes: req.body.length });
});

router.get("/static/*path", (req, res) => {
  res.json({ requestedPath: req.params.path });
});

const server = new HttpServer(router, { idleTimeoutMs: 30_000 });

async function main(): Promise<void> {
  const { port } = await server.listen(3000);
  // eslint-disable-next-line no-console
  console.log(`mini-http listening on http://127.0.0.1:${port}`);

  const shutdown = async (): Promise<void> => {
    // eslint-disable-next-line no-console
    console.log("\nShutting down gracefully...");
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void main();
