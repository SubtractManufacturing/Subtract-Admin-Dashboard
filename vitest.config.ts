import path from "path";
import { configDefaults, defineConfig } from "vitest/config";

const { env } = process;

/**
 * Tests never read `.env`: they get these values, which point at the containers
 * `npm run test:services:up` starts. CI overrides them from the environment.
 * `app/test/setup/network-guard.ts` blocks every host that is not local.
 */
const testEnv = {
  PUBLIC_APP_URL: "http://localhost:3000",
  DATABASE_URL: env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:55432/test_db",
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_ANON_KEY: "test-anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  S3_ENDPOINT: env.S3_ENDPOINT ?? "http://localhost:59090",
  S3_REGION: "us-east-1",
  S3_ACCESS_KEY_ID: "test",
  S3_SECRET_ACCESS_KEY: "test",
  S3_BUCKET: "rfq-contract",
  INTAKE_S3_ENDPOINT: env.INTAKE_S3_ENDPOINT ?? env.S3_ENDPOINT ?? "http://localhost:59090",
  INTAKE_S3_REGION: "us-east-1",
  INTAKE_S3_ACCESS_KEY_ID: "test",
  INTAKE_S3_SECRET_ACCESS_KEY: "test",
  INTAKE_S3_BUCKET: "rfq-intake-contract",
  RFQ_S3_LIST_PAGE_SIZE: "2",
};

const INTEGRATION = "app/**/*.integration.test.{ts,tsx}";
const SERIAL = "app/**/*.serial.integration.test.ts";
/**
 * The default 5 s is too tight on a busy machine, and a timeout costs more than
 * one test: its half-made rows then fail every Sync test, which reads them all.
 */
const REAL_SERVICES_TIMEOUT = 30_000;

/**
 * `npm run test:bugs` runs only the known bugs (`it.fails("BUG: …")`) as
 * ordinary tests, so each one shows up red with the reason it fails.
 */
const revealBugs = {
  name: "reveal-known-bugs",
  enforce: "pre" as const,
  transform: (code: string, id: string) =>
    /\.test\.tsx?$/.test(id) ? code.replace(/\b(it|test)\.fails\b/g, "$1") : undefined,
};

export default defineConfig({
  plugins: env.TEST_REVEAL_BUGS ? [revealBugs] : [],
  resolve: {
    alias: {
      "~": path.resolve(__dirname, "./app"),
    },
  },
  test: {
    globals: true,
    env: testEnv,
    setupFiles: ["./app/test/setup/network-guard.ts"],
    pool: "forks",
    projects: [
      {
        // No Postgres, no S3, no network. Runs in the pre-push hook.
        extends: true,
        test: {
          name: "unit",
          include: ["app/**/*.test.{ts,tsx}"],
          exclude: [...configDefaults.exclude, "**/build/**", INTEGRATION],
        },
      },
      {
        // Real Postgres and S3Mock, files in parallel on one shared database:
        // every test creates its own rows and never touches shared settings.
        extends: true,
        test: {
          name: "integration",
          testTimeout: REAL_SERVICES_TIMEOUT,
          hookTimeout: REAL_SERVICES_TIMEOUT,
          include: [INTEGRATION],
          exclude: [...configDefaults.exclude, "**/build/**", SERIAL],
        },
      },
      {
        // Tests that own global rows: the cutover's Sync (ADR-0014), which works
        // on every Customer and Vendor, and app-wide settings and flags. They
        // start after everything else, one file at a time.
        extends: true,
        test: {
          name: "serial",
          testTimeout: REAL_SERVICES_TIMEOUT,
          hookTimeout: REAL_SERVICES_TIMEOUT,
          include: [SERIAL],
          exclude: [...configDefaults.exclude, "**/build/**"],
          // Review contention needs a blocker and two independent writers.
          env: { DATABASE_POOL_MAX: "3" },
          maxWorkers: 1,
          sequence: { groupOrder: 1 },
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "html", "json-summary", "lcov"],
      include: ["app/**/*.{ts,tsx}"],
      exclude: ["**/*.test.{ts,tsx}", "app/test/**", "app/**/test-support/**", "app/**/test-support.ts"],
      // A floor, not a goal: raise it when coverage rises, never lower it to get
      // a change through. CI only, so partial local runs do not trip over it.
      thresholds: env.CI
        ? {
            lines: 72,
            statements: 71,
            functions: 65,
            branches: 62,
            "app/lib/**/*.ts": { lines: 90, functions: 85 },
          }
        : undefined,
    },
  },
});
