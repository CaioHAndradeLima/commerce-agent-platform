import { defineWorkspace } from "vitest/config";

export default defineWorkspace([
  {
    extends: "./vitest.config.ts",
    test: { name: "unit", include: ["packages/**/*.test.ts", "tests/unit/**/*.test.ts"] },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "integration",
      include: ["tests/integration/**/*.test.ts"],
      testTimeout: 60_000,
      hookTimeout: 120_000,
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "eval-stub",
      include: ["tests/eval/stub/**/*.test.ts"],
      testTimeout: 120_000,
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "eval-live",
      include: ["tests/eval/live/**/*.test.ts"],
      testTimeout: 300_000,
    },
  },
]);