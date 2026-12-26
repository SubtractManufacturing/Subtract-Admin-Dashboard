/**
 * Disposable Postgres and S3 for integration and end-to-end tests, the same
 * way locally and in CI. Data lives in the containers; `down` deletes it.
 *
 *   npm run test:services:up      start both, wait until ready, migrate test_db
 *   npm run test:services:down    remove both
 */
import { spawnSync } from "node:child_process";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

const PG_PORT = process.env.TEST_PG_PORT ?? "55432";
const S3_PORT = process.env.TEST_S3_PORT ?? "59090";
const PG = "subtract-test-pg";
const S3 = "subtract-test-s3";
const DATABASE_URL = `postgres://postgres:postgres@localhost:${PG_PORT}/test_db`;

function docker(args, { allowFailure = false } = {}) {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error) throw new Error(`docker is not available: ${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`docker ${args.slice(0, 2).join(" ")} failed:\n${result.stderr}`);
  }
  return result;
}

const down = () => docker(["rm", "--force", "--volumes", PG, S3], { allowFailure: true });

async function until(name, ready) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await ready()) return;
    await delay(1000);
  }
  throw new Error(`${name} did not become ready:\n${docker(["logs", "--tail", "40", name], { allowFailure: true }).stderr}`);
}

async function up() {
  down();
  docker([
    "run", "--detach", "--name", PG, "--publish", `127.0.0.1:${PG_PORT}:5432`,
    "--env", "POSTGRES_PASSWORD=postgres", "--env", "POSTGRES_DB=test_db",
    "postgres:16",
    // pg-boss always connects with SSL, so the queue needs a (self-signed) certificate.
    "-c", "ssl=on",
    "-c", "ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem",
    "-c", "ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key",
    "-c", "max_connections=200", "-c", "fsync=off",
  ]);
  docker([
    "run", "--detach", "--name", S3, "--publish", `127.0.0.1:${S3_PORT}:9090`,
    "--env", "COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS=rfq-contract,rfq-intake-contract,e2e-app,e2e-intake",
    "adobe/s3mock:5.2.3",
  ]);
  // The image restarts Postgres once while initialising; TCP only opens after that.
  await until(PG, () =>
    docker(["exec", PG, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "test_db"], { allowFailure: true }).status === 0,
  );
  await until(S3, () => fetch(`http://localhost:${S3_PORT}/favicon.ico`).then((r) => r.ok, () => false));

  const migrated = spawnSync("npx", ["drizzle-kit", "migrate"], {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL },
    shell: process.platform === "win32",
  });
  if (migrated.status !== 0) throw new Error("Migrating test_db failed.");
  console.log(`\nReady: ${DATABASE_URL} and http://localhost:${S3_PORT}`);
}

const command = process.argv[2];
if (command === "up") await up();
else if (command === "down") down();
else {
  console.error("Usage: node scripts/test-services.mjs up|down");
  process.exit(1);
}
