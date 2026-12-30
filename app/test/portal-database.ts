import { getEnv } from "~/lib/env.server";

/**
 * True when tests may write to DATABASE_URL: a migrated Postgres on this
 * computer or the CI runner. Portal suites always run in CI, so a missing role,
 * policy or grant fails there. They never provision those themselves.
 */
export function hasLocalDatabase() {
  const value = getEnv("DATABASE_URL") ?? "";
  return (
    URL.canParse(value) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname)
  );
}
