import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 20000,
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules", "dist", "ui/web"],
    env: {
      MKT_SKILLS_DIR: path.resolve(import.meta.dirname, "tests/fixtures/skills"),
    },
  },
});
