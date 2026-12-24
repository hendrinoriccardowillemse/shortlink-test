import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./test/azurite.ts"],
    testTimeout: 20_000,
  },
});
