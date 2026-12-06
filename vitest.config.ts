import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
  environment: "node",
  globals: false,
  reporters: ["default", "junit"],
  outputFile: {
    junit: "reports/junit.xml",
  },
  },
  resolve: {
    alias: {
      "@commerce/eval": path.resolve(__dirname, "packages/eval/src/index.ts"),
      "@commerce/schemas": path.resolve(__dirname, "packages/schemas/src/index.ts"),
      "@commerce/test-fixtures": path.resolve(__dirname, "packages/test-fixtures/src/seed-ids.ts"),
    },
  },
});