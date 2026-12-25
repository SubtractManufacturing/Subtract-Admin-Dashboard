/**
 * Builds the production image and starts it the way production does: migrate,
 * then the web server and the worker, as the unprivileged user. Catches what no
 * other test sees: a file missing from the image, a dependency that is only in
 * devDependencies, a broken entrypoint or health check.
 *
 *   npm run test:services:up && npm run test:docker
 */
import { spawnSync } from "node:child_process";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

const IMAGE = "subtract-admin:smoke";
const NAME = "subtract-docker-smoke";
const WEB = 15590;
const WORKER = 15591;
const PG_PORT = process.env.TEST_PG_PORT ?? "55432";
const S3_PORT = process.env.TEST_S3_PORT ?? "59090";

function docker(args, options = {}) {
  const result = spawnSync("docker", args, { encoding: "utf8", ...options });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`docker ${args[0]} failed\n${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  }
  return result;
}
const psql = (statement) =>
  docker(["exec", "subtract-test-pg", "psql", "-tAU", "postgres", "-d", "docker_smoke", "-c", statement]).stdout.trim();

// From inside the container: under rootless Docker the host cannot reach a
// port opened with --network host.
const get = (url) =>
  JSON.parse(
    docker(["exec", NAME, "node", "-e",
      `fetch("http://localhost:${WEB}${url}").then(async (r) => console.log(JSON.stringify({ status: r.status, body: await r.text() })))`,
    ]).stdout,
  );

const failures = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures.push(name);
}

docker(["build", "--tag", IMAGE, "."], { stdio: "inherit" });
docker(["exec", "subtract-test-pg", "psql", "-qU", "postgres",
  "-c", "drop database if exists docker_smoke with (force)", "-c", "create database docker_smoke"]);
docker(["rm", "--force", NAME], { allowFailure: true });

const env = {
  PORT: WEB,
  WORKER_HEALTH_PORT: WORKER,
  DATABASE_URL: `postgres://postgres:postgres@localhost:${PG_PORT}/docker_smoke`,
  PUBLIC_APP_URL: `http://localhost:${WEB}`,
  RELEASE_VERSION: "0.0.0-smoke",
  SUPABASE_URL: "http://supabase.invalid",
  SUPABASE_ANON_KEY: "smoke",
  SUPABASE_SERVICE_ROLE_KEY: "smoke",
  S3_ENDPOINT: `http://localhost:${S3_PORT}`,
  S3_ACCESS_KEY_ID: "test",
  S3_SECRET_ACCESS_KEY: "test",
  S3_BUCKET: "e2e-app",
};

try {
  docker(["run", "--detach", "--name", NAME, "--network", "host",
    ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), IMAGE]);

  let status = "starting";
  for (let attempt = 0; attempt < 90 && status === "starting"; attempt += 1) {
    await delay(2000);
    status = docker(["inspect", "--format", "{{if .State.Running}}{{.State.Health.Status}}{{else}}exited{{end}}", NAME]).stdout.trim();
  }
  check("the container reports healthy (web and worker)", status === "healthy", status);

  if (status === "healthy") {
    const health = get("/health");
    check("the web server knows its release", JSON.parse(health.body).version === "0.0.0-smoke", health.body);
    const login = get("/login");
    check("the login page renders", login.status === 200 && login.body.includes("Sign In"), String(login.status));
    check("every migration ran", Number(psql("select count(*) from drizzle.__drizzle_migrations")) > 0);
    check("the cutover stage was recorded", psql("select stage from cutover_state") === "shadow");
    check("the worker created its queues", Number(psql("select count(*) from pgboss.queue")) >= 7);
    const chrome = docker(["exec", NAME, "chromium", "--version"], { allowFailure: true });
    check("Chromium for PDFs starts", chrome.status === 0, chrome.stderr);
    check("it does not run as root", docker(["exec", NAME, "id", "-u"]).stdout.trim() !== "0");
  }
  if (failures.length > 0) console.log(docker(["logs", "--tail", "80", NAME]).stdout);
} finally {
  docker(["rm", "--force", NAME], { allowFailure: true });
}
process.exit(failures.length > 0 ? 1 : 0);
