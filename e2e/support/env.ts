/** Settings shared by the stack launcher, the Playwright config and the specs. */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CONVERSION_TEST_URL } from "../../app/test/mocks/handlers";
import { SUPABASE_TEST_URL } from "../../app/test/mocks/users";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const RUN_DIR = path.join(ROOT, "e2e/.run");
/** Every call the web server or worker makes to a mocked service, one JSON per line. */
export const OUTBOX = path.join(RUN_DIR, "outbox.jsonl");

export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 15490);
export const WORKER_HEALTH_PORT = Number(process.env.E2E_WORKER_PORT ?? 15491);
/** Answers 200 only once the web server and the worker are both ready. */
export const READY_PORT = Number(process.env.E2E_READY_PORT ?? 15492);
export const BASE_URL = `http://localhost:${WEB_PORT}`;

const PG_SERVER = process.env.E2E_PG_SERVER ?? "postgres://postgres:postgres@localhost:55432";
export const E2E_DATABASE = "e2e_disposable";
export const DATABASE_URL = `${PG_SERVER}/${E2E_DATABASE}`;
export const MAINTENANCE_URL = `${PG_SERVER}/postgres`;

const S3_ENDPOINT = process.env.S3_ENDPOINT ?? "http://localhost:59090";
export const RFQ_WEBHOOK_SECRET = "e2e-rfq-webhook-secret";

/** The complete environment of the app processes: nothing leaks in from the shell. */
export function appEnv(): NodeJS.ProcessEnv {
  const inherited = ["PATH", "HOME", "TMPDIR", "TEMP", "SystemRoot", "USERPROFILE", "PUPPETEER_EXECUTABLE_PATH", "PUPPETEER_CACHE_DIR"];
  return {
    ...Object.fromEntries(inherited.filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
    NODE_ENV: "production",
    // The production containers run in UTC while the browser is in New York.
    TZ: "UTC",
    PORT: String(WEB_PORT),
    WORKER_HEALTH_PORT: String(WORKER_HEALTH_PORT),
    PUBLIC_APP_URL: BASE_URL,
    RELEASE_VERSION: "0.0.0-e2e",
    DATABASE_URL,
    SUPABASE_URL: SUPABASE_TEST_URL,
    SUPABASE_ANON_KEY: "e2e-anon-key",
    SUPABASE_SERVICE_ROLE_KEY: "e2e-service-role-key",
    S3_ENDPOINT,
    S3_REGION: "us-east-1",
    S3_ACCESS_KEY_ID: "test",
    S3_SECRET_ACCESS_KEY: "test",
    S3_BUCKET: "e2e-app",
    RFQ_INTAKE_ENABLED: "true",
    RFQ_WEBHOOK_SECRET,
    INTAKE_S3_ENDPOINT: S3_ENDPOINT,
    INTAKE_S3_REGION: "us-east-1",
    INTAKE_S3_ACCESS_KEY_ID: "test",
    INTAKE_S3_SECRET_ACCESS_KEY: "test",
    INTAKE_S3_BUCKET: "e2e-intake",
    CONVERSION_API_URL: CONVERSION_TEST_URL,
    CONVERSION_POLLING_INTERVAL: "50",
    POSTMARK_API_TOKEN: "e2e-postmark-token",
    STRIPE_SECRET_KEY: "sk_test_e2e",
    E2E_OUTBOX: OUTBOX,
  };
}
