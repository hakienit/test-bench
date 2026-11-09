import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Used by Storybook (dev and build), Vitest and `vite preview` of the Storybook build.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.tsx"],
    setupFiles: ["./src/test-setup.ts"],
    // Same cap as apps/web: one worker per core made the gate flaky on a laptop.
    maxWorkers: 4,
  },
});
