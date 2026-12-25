/**
 * Mutation testing: Stryker breaks the code in small ways and checks that some
 * test fails. A test that never fails for any break cannot catch a regression.
 *
 *   npx stryker run --mutate app/lib/business-days.ts        one file
 *   npm run test:audit                                       the whole screen
 *
 * @type {import('@stryker-mutator/api/core').PartialStrykerOptions}
 */
export default {
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  vitest: { configFile: "vitest.mutation.config.ts", related: true },
  coverageAnalysis: "perTest",
  // Record every test that catches a mutant, not only the first one.
  disableBail: true,
  // Changing copy or class names says nothing about behaviour.
  mutator: { excludedMutations: ["StringLiteral"] },
  ignoreStatic: true,
  ignorePatterns: [".stryker-tmp*", "reports", "build", "coverage", "e2e", "public", "docs", "supabase", ".agents"],
  tempDirName: ".stryker-tmp",
  reporters: ["clear-text", "json"],
  clearTextReporter: { allowColor: false, logTests: false, reportTests: false, reportScoreTable: true },
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  timeoutMS: 5_000,
};
