import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    __API_BASE__: JSON.stringify("https://magiceye.grasstouchers.gg"),
    __STALE_AFTER_DAYS__: JSON.stringify(3),
  },
  test: {
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
