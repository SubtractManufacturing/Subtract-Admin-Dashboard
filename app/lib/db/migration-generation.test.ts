import { describe, expect, it } from "vitest";
import { guardMigrationGeneration } from "./migration-generation";

describe("Drizzle migration generation", () => {
  it.each([
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CURSOR_AGENT",
  ])("blocks %s even in an interactive terminal", (marker) => {
    expect(() =>
      guardMigrationGeneration(["generate", "--custom"], { [marker]: "1" }, true),
    ).toThrow(/developer/i);
  });

  it("allows an interactive developer using npm with shared SDK settings", () => {
    const env = {
      npm_lifecycle_event: "db:generate",
      CLAUDE_AGENT_SDK_VERSION: "1",
    };
    expect(() => guardMigrationGeneration(["generate"], env, true)).not.toThrow();
  });

  it("blocks noninteractive generation even with a generic CI flag", () => {
    expect(() =>
      guardMigrationGeneration(["generate"], { CI: "true" }, false),
    ).toThrow(/developer/i);
  });

  it("recognizes the command after leading Drizzle options", () => {
    expect(() =>
      guardMigrationGeneration(["--name", "feature", "generate"], {}, false),
    ).toThrow(/developer/i);
  });

  it("ignores generate when it is an option value for another command", () => {
    expect(() =>
      guardMigrationGeneration(["push", "--tablesFilter", "generate"], {}, false),
    ).not.toThrow();
  });

  it("allows the PR migration job to pipe output for drift checks", () => {
    const env = { GITHUB_ACTIONS: "true", GITHUB_JOB: "migrations" };
    expect(() => guardMigrationGeneration(["generate"], env, false)).not.toThrow();
  });

  it.each(["migrate", "push", "studio", "check", "pull", "export"])(
    "leaves %s alone in noninteractive agent sessions",
    (command) => {
      expect(() =>
        guardMigrationGeneration([command], { CURSOR_AGENT: "1" }, false),
      ).not.toThrow();
    },
  );
});
