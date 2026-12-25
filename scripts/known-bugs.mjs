/**
 * Lists every known bug pinned by an `it.fails("BUG: …")` test, with the
 * reason it fails. Needs `npm run test:services:up`.
 *
 *   npm run test:bugs                      all of them
 *   npm run test:bugs -- app/lib/quotes    files matching a filter
 *
 * Exits non-zero only when a marker is wrong: the test passes, or it fails for
 * a reason that is not an assertion (a typo or a timeout proves nothing).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

const dir = mkdtempSync(path.join(tmpdir(), "known-bugs-"));
const report = path.join(dir, "report.json");
spawnSync(
  "npx",
  ["vitest", "run", ...process.argv.slice(2), "-t", "BUG:", "--reporter=json", `--outputFile=${report}`],
  {
    env: { ...process.env, TEST_REVEAL_BUGS: "1" },
    stdio: ["ignore", "ignore", "ignore"],
    shell: process.platform === "win32",
  },
);
const { testResults } = JSON.parse(readFileSync(report, "utf8"));
rmSync(dir, { recursive: true });

let bugs = 0;
const suspect = [];
for (const file of testResults) {
  const tests = file.assertionResults.filter((t) => t.status === "failed" || t.status === "passed");
  if (tests.length === 0) continue;
  console.log(`\n${path.relative(process.cwd(), file.name)}`);
  for (const test of tests) {
    // eslint-disable-next-line no-control-regex
    const reason = (test.failureMessages[0] ?? "passes").replace(/\x1b\[[0-9;]*m/g, "").split("\n")[0].slice(0, 200);
    const asserted = /^(AssertionError|TestingLibraryElementError|Error: (expect|Property failed|Unable to find|promise (resolved|rejected) "))/.test(reason);
    if (!asserted) suspect.push(`${test.title}\n    ${reason}`);
    bugs += 1;
    console.log(`  ${asserted ? "-" : "?"} ${test.title.replace(/^BUG: /, "")}\n      ${reason}`);
  }
}
console.log(`\n${bugs} known bug tests.`);
if (suspect.length > 0) {
  console.log(`\n${suspect.length} not failing on an assertion; check them:\n  ${suspect.join("\n  ")}`);
  process.exit(1);
}
