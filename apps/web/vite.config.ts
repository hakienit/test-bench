import { availableParallelism } from "node:os";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test-setup.ts"],
    // Page tests are CPU-bound. One worker per core (the default) made every file three times slower and the
    // gate flaky; four finish the suite in less than half the time of fifteen.
    maxWorkers: Math.max(1, Math.min(4, availableParallelism() - 1)),
    // Typing-heavy dialog tests take 8-10 s alone on a laptop; under a full gate they passed 15 s.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
