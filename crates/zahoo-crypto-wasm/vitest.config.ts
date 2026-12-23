import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["crates/zahoo-crypto-wasm/tests/**/*.test.ts"],
    testTimeout: 20_000,
  },
});
