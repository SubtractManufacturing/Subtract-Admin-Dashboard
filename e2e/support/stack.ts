/**
 * Starts the whole product for the browser run: a freshly migrated database,
 * the production web server and the production worker. Playwright runs this as
 * its `webServer` and waits for READY_PORT.
 *
 *   npm run test:services:up && npm run build && npx tsx e2e/support/stack.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import postgres from "postgres";

import { SESSION_COOKIE, TEST_USERS, sessionCookieValue } from "../../app/test/mocks/users";
import { emptyBuckets } from "./intake";
import { seedBaseline } from "./seed";
import {
  BASE_URL,
  DATABASE_URL,
  E2E_DATABASE,
  MAINTENANCE_URL,
  OUTBOX,
  READY_PORT,
  ROOT,
  RUN_DIR,
  WORKER_HEALTH_PORT,
  appEnv,
} from "./env";

const LOCAL = new Set(["localhost", "127.0.0.1"]);
const children: ChildProcess[] = [];

async function recreateDatabase() {
  if (!LOCAL.has(new URL(MAINTENANCE_URL).hostname)) {
    throw new Error("The e2e run drops and recreates its database; it only accepts a local Postgres.");
  }
  const admin = postgres(MAINTENANCE_URL, { max: 1, onnotice: () => {} });
  await admin.unsafe(`drop database if exists ${E2E_DATABASE} with (force)`);
  await admin.unsafe(`create database ${E2E_DATABASE}`);
  await admin.end();

  const migrated = spawnSync("npx", ["drizzle-kit", "migrate"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL },
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (migrated.status !== 0) throw new Error(`Migration failed:\n${migrated.stdout}\n${migrated.stderr}`);
}

function start(name: string, args: string[]) {
  const preload = pathToFileURL(path.join(ROOT, "e2e/support/preload.ts")).href;
  const child = spawn(process.execPath, ["--import", "tsx", "--import", preload, ...args], {
    cwd: ROOT,
    env: appEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => process.stdout.write(`[${name}] ${chunk}`));
  }
  child.on("exit", (code) => {
    if (!stopping) {
      console.error(`[stack] ${name} exited with code ${code}`);
      stop(1);
    }
  });
  children.push(child);
}

let stopping = false;
function stop(code: number) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 1500);
}

const answers = (url: string) => fetch(url).then((response) => response.ok, () => false);

/**
 * The first visit to Settings creates the missing feature flags. Two first
 * visits at once collide on the unique key and one gets a 500, so make it here.
 */
async function createFeatureFlags() {
  const cookie = `${SESSION_COOKIE}=${sessionCookieValue(TEST_USERS.dev)}`;
  const response = await fetch(`${BASE_URL}/settings`, { headers: { cookie }, redirect: "manual" });
  if (response.status !== 200) throw new Error(`The first visit to /settings answered ${response.status}.`);
}

async function main() {
  for (const file of ["build/server/index.js", "build/worker.js"]) {
    if (!existsSync(path.join(ROOT, file))) throw new Error(`${file} is missing; run \`npm run build\` first.`);
  }
  mkdirSync(RUN_DIR, { recursive: true });
  writeFileSync(OUTBOX, "");
  await Promise.all([recreateDatabase(), emptyBuckets()]);
  await seedBaseline();

  // The worker creates the pg-boss schema that the web server's producer needs.
  start("worker", ["build/worker.js"]);
  start("web", ["node_modules/@remix-run/serve/dist/cli.js", "build/server/index.js"]);

  let flagsCreated: Promise<void> | undefined;
  http
    .createServer(async (_request, response) => {
      const ready = (await Promise.all([
        answers(`${BASE_URL}/health`),
        answers(`http://localhost:${WORKER_HEALTH_PORT}/health`),
      ])).every(Boolean);
      if (ready) await (flagsCreated ??= createFeatureFlags());
      response.writeHead(ready ? 200 : 503).end();
    })
    .listen(READY_PORT);
}

process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));
main().catch((error) => {
  console.error("[stack]", error);
  stop(1);
});
