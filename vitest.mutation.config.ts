import { configDefaults, defineConfig } from "vitest/config";

import base from "./vitest.config";

/**
 * Flat config for Stryker, which cannot use Vitest projects. Unit tests only,
 * unless MUTATION_TESTS lists files or globs (comma separated); integration
 * tests then need `test:services:up` and Stryker's `--concurrency 1`.
 */
const chosen = process.env.MUTATION_TESTS?.split(",").filter(Boolean);

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    projects: undefined,
    coverage: undefined,
    include: chosen ?? ["app/**/*.test.{ts,tsx}"],
    exclude: [
      ...configDefaults.exclude,
      ...(chosen ? [] : ["app/**/*.integration.test.{ts,tsx}"]),
    ],
  },
});
