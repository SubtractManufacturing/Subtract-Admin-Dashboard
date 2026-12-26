import { configDefaults, defineConfig } from "vitest/config";

import base from "./vitest.config";

/**
 * Flat config for Stryker, which cannot use Vitest projects. Unit tests only,
 * unless MUTATION_TESTS lists files or globs (comma separated); integration
 * tests then need `test:services:up` and Stryker's `--concurrency 1`.
 */
const chosen = process.env.MUTATION_TESTS?.split(",").filter(Boolean);

/** Known bugs fail already, so they cannot notice a break. */
const skipKnownBugs = {
  name: "skip-known-bugs",
  enforce: "pre" as const,
  transform: (code: string, id: string) =>
    /\.test\.tsx?$/.test(id) ? code.replace(/\b(it|test)\.fails\b/g, "$1.skip") : undefined,
};

export default defineConfig({
  ...base,
  plugins: [skipKnownBugs],
  test: {
    ...base.test,
    projects: undefined,
    include: chosen ?? ["app/**/*.test.{ts,tsx}"],
    exclude: [
      ...configDefaults.exclude,
      ...(chosen ? [] : ["app/**/*.integration.test.{ts,tsx}"]),
    ],
  },
});
