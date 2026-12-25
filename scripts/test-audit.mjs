/**
 * Screens for tests that have never caught a regression, and says which of them
 * could. Three sources of evidence, weakest first:
 *
 *   git   a bug-fix commit changed the test together with the code
 *   CI    the test failed in a PR Checks run (GitHub keeps logs for 90 days)
 *   mutation   the test fails when the code it runs is broken (unit tests only):
 *              first with whole blocks emptied; tests that miss that get a second
 *              chance against small changes to the same files, because "does not
 *              do X" still holds when the code does nothing at all
 *
 * "Never failed in CI" alone is no reason to delete a test: most regressions are
 * caught locally. A test that runs code and passes however that code is broken
 * is: it goes into the "cannot catch" list, and the exit code is 1.
 *
 *   npm run test:audit                      everything (slow the first time)
 *   npm run test:audit -- app/lib/email     only tests under a path
 *   npm run test:audit -- --no-run          reuse the last mutation report
 *
 * Writes reports/test-audit.md. Tests listed in scripts/test-audit-allow.json
 * are accepted, each with its reason. Known bugs (`it.fails`) are left out: they
 * fail already, so breaking the code tells nothing (`npm run test:bugs` checks them).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const args = process.argv.slice(2);
const run = !args.includes("--no-run");
const scope = args.find((arg) => !arg.startsWith("--")) ?? "app";
const allowed = JSON.parse(readFileSync("scripts/test-audit-allow.json", "utf8"));

const capture = (command, commandArgs) =>
  execFileSync(command, commandArgs, { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "ignore"] });

const testFiles = capture("git", ["ls-files", "-co", "--exclude-standard", scope])
  .split("\n")
  .filter((file) => /\.test\.tsx?$/.test(file) && existsSync(file));
const isUnit = (file) => !/\.integration\.test\.tsx?$/.test(file);

/** Test file -> subjects of bug-fix commits that changed it along with app code. */
function gitEvidence() {
  const log = capture("git", ["log", "--no-merges", "--format=%x00%s", "--name-only", "--", "app"]);
  const evidence = new Map();
  for (const entry of log.split("\0").filter(Boolean)) {
    const [subject, ...files] = entry.split("\n").filter(Boolean);
    if (!/^(fix|hotfix|revert)\b/i.test(subject)) continue;
    if (!files.some((file) => /\.tsx?$/.test(file) && !/\.test\.|^app\/test\//.test(file))) continue;
    for (const file of files.filter((name) => /\.test\.tsx?$/.test(name))) {
      evidence.set(file, [...(evidence.get(file) ?? []), subject]);
    }
  }
  return evidence;
}

/** Test file -> number of PR Checks runs in which it failed. Null without `gh`. */
function ciEvidence() {
  try {
    const runs = JSON.parse(
      capture("gh", ["run", "list", "--workflow", "PR Checks", "--status", "failure", "--limit", "500", "--json", "databaseId,createdAt"]),
    );
    const cutoff = Date.now() - 89 * 24 * 3600 * 1000;
    const evidence = new Map();
    let read = 0;
    for (const { databaseId, createdAt } of runs) {
      if (Date.parse(createdAt) < cutoff) continue;
      let log;
      try {
        // `gh run view --log-failed` can print nothing at all, so ask for each job.
        const { jobs } = JSON.parse(capture("gh", ["run", "view", String(databaseId), "--json", "jobs"]));
        log = jobs
          .filter(({ conclusion }) => conclusion === "failure")
          .map((job) => capture("gh", ["api", `repos/{owner}/{repo}/actions/jobs/${job.databaseId}/logs`]))
          .join("\n");
      } catch {
        continue; // expired
      }
      read += 1;
      // eslint-disable-next-line no-control-regex
      log = log.replace(/\x1b\[[0-9;]*m/g, "");
      const failed = new Set([...log.matchAll(/FAIL\S*\s+(?:\|?\w+\|?\s+)?(app\/\S+\.test\.tsx?)/g)].map((match) => match[1]));
      for (const file of failed) evidence.set(file, (evidence.get(file) ?? 0) + 1);
    }
    return { evidence, read };
  } catch {
    return null;
  }
}

function runMutation(pass, tests, files) {
  const result = spawnSync("npx", ["stryker", "run"], {
    stdio: "inherit",
    env: {
      ...process.env,
      MUTATION_AUDIT: pass,
      MUTATION_TESTS: tests.join(","),
      ...(files && { MUTATION_FILES: files.join(",") }),
    },
    shell: process.platform === "win32",
  });
  if (result.status !== 0) throw new Error("Stryker did not finish; see its output above.");
}

/** Per test: the files it ran broken code in, how many breaks it met and how many it noticed. */
function mutationEvidence(pass) {
  const report = JSON.parse(readFileSync(`reports/mutation/${pass}.json`, "utf8"));
  const tests = new Map();
  for (const [file, { tests: list }] of Object.entries(report.testFiles)) {
    for (const test of list) tests.set(test.id, { file, name: test.name, ran: 0, caught: 0, sources: new Set() });
  }
  for (const [source, { mutants }] of Object.entries(report.files)) {
    for (const { status, coveredBy = [], killedBy = [] } of mutants) {
      // A timeout names no test, so it is evidence for none and against none.
      if (status !== "Killed" && status !== "Survived") continue;
      for (const test of coveredBy.map((id) => tests.get(id)).filter(Boolean)) {
        test.ran += 1;
        test.sources.add(source);
      }
      for (const id of killedBy) if (tests.has(id)) tests.get(id).caught += 1;
    }
  }
  return [...tests.values()];
}

const inScope = ({ file, name }) => testFiles.includes(file) && !name.includes("BUG:");
const missed = ({ ran, caught }) => ran > 0 && caught === 0;

const unit = testFiles.filter(isUnit);
if (run) runMutation("coarse", unit);
const tests = mutationEvidence("coarse").filter(inScope);
const suspects = tests.filter(missed);
if (suspects.length > 0) {
  if (run) {
    const unique = (list) => [...new Set(list)];
    runMutation("fine", unique(suspects.map(({ file }) => file)), unique(suspects.flatMap(({ sources }) => [...sources])));
  }
  const second = new Map(mutationEvidence("fine").map((test) => [`${test.file} ${test.name}`, test]));
  for (const test of suspects) {
    const { ran = 0, caught = 0 } = second.get(`${test.file} ${test.name}`) ?? {};
    test.ran += ran;
    test.caught += caught;
  }
}
const git = gitEvidence();
const ci = ciEvidence();

const cannotCatch = tests.filter(missed);
const unexplained = cannotCatch.filter(({ file, name }) => !allowed[file]?.[name]);
const nothingToBreak = tests.filter(({ ran }) => ran === 0);

const byFile = testFiles.map((file) => {
  const own = tests.filter((test) => test.file === file);
  const fixes = git.get(file) ?? [];
  return {
    file,
    fixes,
    ciFailures: ci?.evidence.get(file) ?? 0,
    tests: own.length,
    caught: own.filter((test) => test.caught > 0).length,
  };
});
const proven = byFile.filter(({ fixes, ciFailures }) => fixes.length > 0 || ciFailures > 0);
const cell = (text) => text.replaceAll("|", "\\|");

const lines = [
  "# Test audit",
  "",
  `- ${testFiles.length} test files, ${tests.length} unit and component tests screened with mutation.`,
  `- **${proven.length} files** have a record: changed by a bug fix, or red in CI${ci ? ` (${ci.read} failed runs with logs)` : " (CI history not read: needs `gh`)"}.`,
  `- **${cannotCatch.length} tests** run code yet pass however it is broken; ${cannotCatch.length - unexplained.length} of them are accepted in scripts/test-audit-allow.json.`,
  `- ${nothingToBreak.length} tests ran no block that could be judged (constants, one-line expressions, timeouts).`,
  "",
  "## Cannot catch a regression",
  "",
  ...(unexplained.length === 0
    ? ["None."]
    : ["Strengthen, delete, or accept with a reason.", "", "| Test | Breaks it missed |", "|---|---|",
       ...unexplained.sort((a, b) => a.file.localeCompare(b.file)).map(({ file, name, ran }) => `| \`${file}\` ${cell(name)} | ${ran} |`)]),
  "",
  "## Files with a record",
  "",
  "| File | Red in CI | Bug fixes |",
  "|---|---|---|",
  ...proven.sort((a, b) => b.ciFailures - a.ciFailures || b.fixes.length - a.fixes.length)
    .map(({ file, ciFailures, fixes }) => `| \`${file}\` | ${ciFailures} | ${cell(fixes.slice(0, 2).join("; "))} |`),
  "",
];
mkdirSync("reports", { recursive: true });
writeFileSync("reports/test-audit.md", lines.join("\n"));
writeFileSync("reports/test-audit.json", JSON.stringify({ byFile, cannotCatch, nothingToBreak }, null, 1));
console.log(lines.slice(0, 8).join("\n"));
console.log("Full report: reports/test-audit.md");
process.exit(unexplained.length > 0 ? 1 : 0);
