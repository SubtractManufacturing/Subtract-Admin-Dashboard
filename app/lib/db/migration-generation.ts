export function guardMigrationGeneration(
  args: string[],
  env: Record<string, string | undefined>,
  interactive: boolean,
) {
  // Drizzle accepts --option=value and --option value before the command.
  let index = 0;
  while (args[index]?.startsWith("-")) {
    index += args[index].includes("=") ? 1 : 2;
  }
  if (args[index] !== "generate") return;

  const agent =
    env.CODEX_THREAD_ID ||
    env.CODEX_SESSION_ID ||
    env.CLAUDECODE ||
    env.CLAUDE_CODE_ENTRYPOINT ||
    env.CURSOR_AGENT;

  // The migrations job in pr-checks.yml pipes both drift checks through tee.
  const driftCheck =
    env.GITHUB_ACTIONS === "true" && env.GITHUB_JOB === "migrations";
  if (agent || (!interactive && !driftCheck)) {
    throw new Error(
      "Leave schema changes in place. A developer must run npm run db:generate " +
        "in an interactive terminal when the feature is ready to merge.",
    );
  }
}
