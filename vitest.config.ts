import { defineConfig } from "vitest/config";

// Standalone (no vite-plugin-solid): the tests cover plain TS modules, and the
// plugin would force a jsdom environment we don't need.
export default defineConfig({
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
