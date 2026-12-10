import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Real Auth + Meowsenger handlers in one node process. Meowsenger's src/index.ts re-exports the Durable Objects, which import the
// workerd-only `cloudflare:workers`; alias it to Meowsenger's own node stub (DOs are faked by the harness, see src/world.ts).
export default defineConfig({
  resolve: { alias: { "cloudflare:workers": fileURLToPath(new URL("../meowsenger/test/cloudflare-workers-stub.ts", import.meta.url)) } },
  test: {
    pool: "threads",
    testTimeout: 60_000,
    ...(process.env.VITEST_MAX_WORKERS ? { maxWorkers: Number(process.env.VITEST_MAX_WORKERS) } : {}),
  },
});
