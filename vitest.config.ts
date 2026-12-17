import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "infra/lib/**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
  },
});
