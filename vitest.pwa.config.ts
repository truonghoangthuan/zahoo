import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src-pwa/**/*.test.ts", "supabase/functions/**/*.test.ts"],
  },
});
