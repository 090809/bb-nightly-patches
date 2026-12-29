import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    include: ["app/**/*.test.{ts,tsx}", "server.test.ts"],
    exclude: ["node_modules/**", "dist/**"],
    silent: "passed-only",
  },
});
