/** Endpoints for machines: health check, RFQ intake webhook, and the queue smoke test. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.RFQ_INTAKE_ENABLED = "true";
  process.env.RFQ_WEBHOOK_SECRET = "webhook-secret";
  process.env.RELEASE_VERSION = "9.8.7";
});

import "~/test/route-stage";
import { createHmac, randomUUID } from "node:crypto";

import { clearEnvCache } from "~/lib/env.server";
import { QUEUES } from "~/lib/queue/types";
import * as webhook from "~/routes/api.rfq-intake.webhook";
import * as health from "~/routes/health";
import * as mockJobs from "~/routes/workers.mock";
import { mockServices } from "~/test/mocks/server";
import { useQueue as testQueue } from "~/test/queue-harness";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";

mockServices();
beforeAll(seedStaff);
const queue = testQueue(QUEUES.RFQ_IMPORT, QUEUES.MOCK_JOB);
beforeEach(async () => {
  await queue.clear();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("GET /health", () => {
  it("answers without a session or database, and is never cached", async () => {
    const response = await callLoader(health.loader, "/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toMatchObject({ status: "healthy", version: "9.8.7" });
  });
});

describe("the RFQ intake webhook", () => {
  const PATH = "/api/rfq-intake/webhook";
  const body = () => ({ receipt_key: `intake/${randomUUID()}/meta/receipt.json` });
  const sign = (payload: unknown, secret = "webhook-secret") =>
    `sha256=${createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex")}`;
  const post = (payload: unknown, signature?: string) =>
    callAction(webhook.action, PATH, { json: payload, headers: signature ? { "x-rfq-signature": signature } : {} });
  const queued = async () => (await queue.jobs<{ receiptKey: string }>(QUEUES.RFQ_IMPORT)).map(({ data }) => data.receiptKey);

  afterEach(() => {
    process.env.RFQ_INTAKE_ENABLED = "true";
    clearEnvCache();
  });

  it("queues a signed receipt once, however often it is delivered", async () => {
    const payload = body();
    for (let delivery = 0; delivery < 2; delivery += 1) {
      expect((await post(payload, sign(payload))).status).toBe(202);
    }
    expect(await queued()).toEqual([payload.receipt_key]);
  });

  it("refuses a missing signature, another secret, and a changed body", async () => {
    const payload = body();
    for (const signature of [undefined, sign(payload, "guess"), sign(body()), "sha256="]) {
      expect((await post(payload, signature)).status, signature).toBe(401);
    }
    expect(await queued()).toEqual([]);
  });

  it("does not accept a staff session in place of the signature", async () => {
    expect((await callAction(webhook.action, PATH, { as: "dev", json: body() })).status).toBe(401);
  });

  it("queues nothing while intake is switched off", async () => {
    process.env.RFQ_INTAKE_ENABLED = "false";
    clearEnvCache();
    const payload = body();
    expect((await post(payload, sign(payload))).status).toBe(503);
    expect(await queued()).toEqual([]);
  });

  it("answers 405 in a browser", async () => {
    expect((await callLoader(webhook.loader, PATH)).status).toBe(405);
  });
});

describe("POST /workers/mock", () => {
  it("queues the message", async () => {
    const response = await callAction(mockJobs.action, "/workers/mock", { as: "dev", json: { message: "ping" } });
    expect(await response.json()).toMatchObject({ success: true, queue: "mock-job" });
    expect((await queue.jobs<{ message: string }>(QUEUES.MOCK_JOB)).map(({ data }) => data.message)).toEqual(["ping"]);
  });

  it("queues nothing for another method", async () => {
    expect((await callAction(mockJobs.action, "/workers/mock", { method: "PUT", json: {} })).status).toBe(405);
    expect(await queue.jobs(QUEUES.MOCK_JOB)).toHaveLength(0);
  });

  it("queues nothing for anyone but Dev", async () => {
    await callAction(mockJobs.action, "/workers/mock", { json: { message: "spam" } });
    expect(await queue.jobs(QUEUES.MOCK_JOB)).toHaveLength(0);
    for (const as of ["user", "admin"] as const) {
      expect((await callAction(mockJobs.action, "/workers/mock", { as, json: {} })).status).toBe(403);
    }
    expect(await queue.jobs(QUEUES.MOCK_JOB)).toHaveLength(0);
  });
});
