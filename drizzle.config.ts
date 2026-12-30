import "dotenv/config";
import { defineConfig } from "drizzle-kit";
import { guardMigrationGeneration } from "./app/lib/db/migration-generation";
import { getEnv } from "./app/lib/env.server";

guardMigrationGeneration(
  process.argv.slice(2),
  process.env,
  Boolean(process.stdin.isTTY && process.stdout.isTTY),
);

export default defineConfig({
  dialect: "postgresql",
  schema: "./app/lib/db/schema.ts",
  out: "./drizzle",
  // Push would otherwise try to create this role again on every run.
  entities: { roles: { include: ["subtract_portal"] } },
  dbCredentials: {
    // Prefer session pooler (DATABASE_URL) — see getQueueDatabaseUrl() for pg-boss.
    url: getEnv("DATABASE_URL") || getEnv("DATABASE_DIRECT_URL")!,
  },
});
