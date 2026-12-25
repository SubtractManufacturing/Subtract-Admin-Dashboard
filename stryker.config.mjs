/**
 * Mutation testing: Stryker breaks the code in small ways and checks that some
 * test fails. A test that never fails for any break cannot catch a regression.
 *
 *   npx stryker run --mutate app/lib/business-days.ts        one file, every kind of break
 *   npm run test:audit                                       the whole screen (coarse breaks)
 */
import process from "node:process";

/** Set by test-audit.mjs: "coarse" for the whole app, then "fine" for what is left. */
const audit = process.env.MUTATION_AUDIT;
const files = process.env.MUTATION_FILES?.split(",") ?? [
  "app/**/*.{ts,tsx}", "!app/**/*.test.{ts,tsx}", "!app/test/**", "!app/**/test-support*", "!app/**/test-support/**",
];
const EVERY_KIND = [
  "ArithmeticOperator", "ArrayDeclaration", "ArrowFunction", "AssignmentOperator", "BlockStatement",
  "BooleanLiteral", "ConditionalExpression", "EqualityOperator", "LogicalOperator", "MethodExpression",
  "ObjectLiteral", "OptionalChaining", "Regex", "StringLiteral", "UnaryOperator", "UpdateOperator",
];
/** Emptying a whole block or function: a test that survives this checks nothing in it. */
const COARSE = ["BlockStatement", "ArrowFunction"];

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  vitest: { configFile: "vitest.mutation.config.ts", related: true },
  coverageAnalysis: "perTest",
  // Record every test that catches a mutant, not only the first one.
  disableBail: true,
  // Changing copy or class names says nothing about behaviour.
  mutator: { excludedMutations: audit === "coarse" ? EVERY_KIND.filter((kind) => !COARSE.includes(kind)) : ["StringLiteral"] },
  ignoreStatic: true,
  ignorePatterns: [".stryker-tmp*", "reports", "build", "coverage", "e2e", "public", "docs", "supabase", ".agents"],
  tempDirName: ".stryker-tmp",
  reporters: audit ? ["progress-append-only", "json"] : ["clear-text", "json"],
  clearTextReporter: { allowColor: false, logTests: false, reportTests: false, reportScoreTable: true },
  jsonReporter: { fileName: `reports/mutation/${audit ?? "mutation"}.json` },
  // Here, not on the command line: Stryker splits --mutate at every comma.
  ...(audit && { mutate: files }),
  incremental: Boolean(audit),
  incrementalFile: `reports/mutation/incremental-${audit}.json`,
  timeoutMS: 5_000,
  // Each worker needs about 500 MB. The default is one per core, less one.
  ...(process.env.MUTATION_WORKERS && { concurrency: Number(process.env.MUTATION_WORKERS) }),
};
