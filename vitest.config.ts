import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Integration tests bind real sockets; keep them serial-ish to avoid
    // port pressure flakiness on constrained CI runners while still allowing
    // file-level parallelism.
    pool: "threads",
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
