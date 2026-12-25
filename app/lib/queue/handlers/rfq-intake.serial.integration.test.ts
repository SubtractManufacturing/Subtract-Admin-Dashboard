import "~/test/route-stage";
/**
 * A website request from the signed webhook to the quote, the shop's follow-up
 * jobs and the acknowledgment email: real queue, buckets and rows.
 */
import { createHmac, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { retryActionItemNow } from "~/lib/action-items.server";
import { db } from "~/lib/db";
import { developerSettings, quoteParts, rfqImportLedger } from "~/lib/db/schema";
import { clearEnvCache } from "~/lib/env.server";
import { RFQ_INTAKE_SETTINGS } from "~/lib/developerSettings";
import { getIntakeS3Config } from "~/lib/rfq-intake/intake-s3.server";
import {
  getRfqWebhookSetting,
  saveRfqWebhookSetting,
  sendRfqTestEvent,
} from "~/lib/rfq-intake/outbound-webhook.server";
import { awsRfqCanonicalStorage, awsRfqIntakeStorage } from "~/lib/rfq-intake/storage.server";
import { listRfqIntakeSubmissions, retryRfqIntakeSubmission } from "~/lib/rfq-intake/submissions.server";
import * as webhookRoute from "~/routes/api.rfq-intake.webhook";
import { emailsFor, ownEmailConfig } from "~/test/email-fixtures";
import { mockServices } from "~/test/mocks/server";
import { useQueue as testQueue } from "~/test/queue-harness";
import {
  failureItemFor,
  ledgerFor,
  manifestFor,
  putIntakeObject,
  quotesFor,
  receiptFor,
  rfqSubmissions,
  type Submission,
} from "~/test/rfq-fixtures";
import { callAction } from "~/test/route-harness";
import { sendRfqImportJob } from "../producer.server";
import { QUEUES, type RfqImportPayload, type RfqReceiptScanPayload } from "../types";
import { handleRfqImport, handleRfqReceiptScan } from "./rfq-intake";

const SECRET = "whsec-test";
vi.hoisted(() => {
  process.env.RFQ_INTAKE_ENABLED = "true";
  process.env.RFQ_WEBHOOK_SECRET = "whsec-test";
  process.env.POSTMARK_SERVER_TOKEN = "test-token";
});

const HOOK = "https://hooks.example/rfq";
const services = mockServices();
const config = ownEmailConfig();
const rfq = rfqSubmissions();
const queue = testQueue(
  QUEUES.RFQ_IMPORT,
  QUEUES.RFQ_RECEIPT_SCAN,
  QUEUES.SEND_EMAIL,
  QUEUES.CAD_CONVERSION,
  QUEUES.DRAWING_THUMBNAIL,
);
const admin = { userId: "system", role: "Admin" as const };

const runImport = () => queue.runDue<RfqImportPayload>(QUEUES.RFQ_IMPORT, handleRfqImport);
async function intakeObjects(submission: Submission): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await awsRfqIntakeStorage.list(`intake/${submission.sessionId}/`, cursor);
    keys.push(...page.objects.map((object) => object.key));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return keys;
}

function postWebhook(submission: Submission, secret = SECRET) {
  const body = JSON.stringify({ receipt_key: submission.receiptKey });
  return callAction(webhookRoute.action, "/api/rfq-intake/webhook", {
    json: { receipt_key: submission.receiptKey },
    headers: { "x-rfq-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` },
  });
}

/** Requests to the intake bucket that `path` names answer 403 until `repair` is called. */
function breakIntake(method: "get" | "post", path: string) {
  const { endpoint, bucket } = getIntakeS3Config();
  let broken = true;
  services.use(
    http[method](`${endpoint}/${bucket}${path}`, () => (broken ? new HttpResponse("denied", { status: 403 }) : undefined)),
  );
  return { repair: () => void (broken = false) };
}
/** Deleting intake objects is a POST to the bucket itself. */
const breakCleanup = () => breakIntake("post", "/");

/** The scan sees the whole bucket; do not import what other tests left there. */
async function keepOnlyJobFor(submission: Submission) {
  await db.execute(sql`
    delete from pgboss.job
    where name = ${QUEUES.RFQ_IMPORT} and data ->> 'receiptKey' <> ${submission.receiptKey}`);
}

async function setWebhookUrl(value: string | null) {
  await db.delete(developerSettings).where(eq(developerSettings.key, RFQ_INTAKE_SETTINGS.OUTBOUND_WEBHOOK_URL));
  if (value) await db.insert(developerSettings).values({ key: RFQ_INTAKE_SETTINGS.OUTBOUND_WEBHOOK_URL, value });
}

beforeEach(async () => {
  await queue.clear();
  await setWebhookUrl(null);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterAll(() => setWebhookUrl(null));

describe("a website request", () => {
  it("becomes one quote with its files, follow-up jobs and one acknowledgment", async () => {
    await config.createTemplate("quote_auto_created", { toTemplate: "{{submissionEmail}}" });
    const submission = await rfq.upload();
    const response = await postWebhook(submission);
    expect(response.status).toBe(202);
    expect((await runImport())?.error).toBeNull();

    const [quote, ...others] = await quotesFor(submission);
    expect(others).toEqual([]);
    expect(quote).toMatchObject({ status: "RFQ", createdById: "system", total: "0.00" });
    const ledger = await ledgerFor(submission);
    expect(ledger).toMatchObject({ status: "completed", quoteId: quote.id, attemptCount: 1 });

    const [part] = await db.select().from(quoteParts).where(eq(quoteParts.quoteId, quote.id));
    expect(await awsRfqCanonicalStorage.head(part.partFileUrl!)).toMatchObject({ size: "ISO-10303-21;".length });
    expect(await awsRfqCanonicalStorage.head(`rfq-intake-archives/${submission.receiptNumber}.zip`)).not.toBeNull();
    expect(await intakeObjects(submission)).toEqual([]);

    expect((await queue.jobs(QUEUES.CAD_CONVERSION)).map((job) => job.data)).toEqual([
      { entityType: "quote_part", entityId: part.id },
    ]);
    expect(await queue.jobs(QUEUES.DRAWING_THUMBNAIL)).toHaveLength(1);
    expect(await emailsFor("quote", quote.id)).toMatchObject([{ toAddresses: [submission.email], source: "system" }]);
  });

  it("is imported once when the webhook, the scan and the worker all repeat themselves", async () => {
    await config.createTemplate("quote_auto_created");
    const submission = await rfq.upload();
    await postWebhook(submission);
    await postWebhook(submission);
    await sendRfqImportJob({ receiptKey: submission.receiptKey });
    const mine = async () =>
      (await queue.jobs<RfqImportPayload>(QUEUES.RFQ_IMPORT)).filter((job) => job.data.receiptKey === submission.receiptKey);
    expect(await mine()).toHaveLength(1);

    await runImport();
    await sendRfqImportJob({ receiptKey: submission.receiptKey });
    await runImport();
    const quotes = await quotesFor(submission);
    expect(quotes).toHaveLength(1);
    expect(await emailsFor("quote", quotes[0].id)).toHaveLength(1);
  });

  it("is refused when the signature is wrong, and nothing is queued", async () => {
    const submission = await rfq.upload();
    expect((await postWebhook(submission, "guess")).status).toBe(401);
    expect(await queue.jobs(QUEUES.RFQ_IMPORT)).toEqual([]);
  });

  it("is found by the periodic scan when the webhook never arrived", async () => {
    const submission = await rfq.upload();
    await queue.boss().send(QUEUES.RFQ_RECEIPT_SCAN, { triggeredAt: "2026-09-21T00:00:00Z" });
    const scan = await queue.runDue<RfqReceiptScanPayload>(QUEUES.RFQ_RECEIPT_SCAN, handleRfqReceiptScan);
    expect(scan?.error).toBeNull();
    expect((await queue.jobs<RfqImportPayload>(QUEUES.RFQ_IMPORT)).map((job) => job.data.receiptKey)).toContain(
      submission.receiptKey,
    );
  });

  it("is left alone while intake is switched off", async () => {
    const submission = await rfq.upload();
    await sendRfqImportJob({ receiptKey: submission.receiptKey });
    process.env.RFQ_INTAKE_ENABLED = "false";
    clearEnvCache();
    try {
      await runImport();
      expect((await postWebhook(submission)).status).toBe(503);
    } finally {
      process.env.RFQ_INTAKE_ENABLED = "true";
      clearEnvCache();
    }
    expect(await quotesFor(submission)).toEqual([]);
    expect(await intakeObjects(submission)).toContain(submission.receiptKey);
  });
});

describe("when part of the import fails", () => {
  it("creates no quote for an incomplete upload, keeps the files, and imports it after a retry", async () => {
    const submission = await rfq.upload();
    await putIntakeObject(`intake/${submission.sessionId}/meta/manifest.json`, {
      ...manifestFor(submission),
      parts: [{ ...manifestFor(submission).parts[0], part_file_key: `intake/${submission.sessionId}/parts/${randomUUID()}_gone.step` }],
    });
    await postWebhook(submission);
    await runImport();
    expect(await quotesFor(submission)).toEqual([]);
    expect(await ledgerFor(submission)).toMatchObject({
      status: "permanent_failure",
      errorClassification: "validation",
      errorDetail: expect.stringMatching(/Referenced CAD object is missing/),
    });
    expect(await failureItemFor(submission)).toMatchObject({ status: "active", type: "rfq_import_failure" });
    expect(await intakeObjects(submission)).toContain(submission.receiptKey);

    await putIntakeObject(`intake/${submission.sessionId}/meta/manifest.json`, manifestFor(submission));
    await retryRfqIntakeSubmission(submission.receiptKey, admin);
    await runImport();
    expect(await quotesFor(submission)).toHaveLength(1);
    expect(await ledgerFor(submission)).toMatchObject({ status: "completed", errorDetail: null });
    expect(await failureItemFor(submission)).toMatchObject({ status: "resolved" });
  });

  it("keeps the one quote when only the cleanup fails, and finishes on the next scan", async () => {
    await config.createTemplate("quote_auto_created");
    const submission = await rfq.upload();
    await postWebhook(submission);
    const cleanup = breakCleanup();
    await runImport();
    const [quote] = await quotesFor(submission);
    expect(await ledgerFor(submission)).toMatchObject({ status: "cleanup_pending", quoteId: quote.id });
    expect(await intakeObjects(submission)).not.toEqual([]);

    cleanup.repair();
    await handleRfqReceiptScan([]);
    await keepOnlyJobFor(submission);
    await runImport();
    expect((await quotesFor(submission)).map((row) => row.id)).toEqual([quote.id]);
    expect(await ledgerFor(submission)).toMatchObject({ status: "completed", errorDetail: null });
    expect(await intakeObjects(submission)).toEqual([]);
    expect(await emailsFor("quote", quote.id)).toHaveLength(1);
  });

  it("does not attach a second request that reuses a receipt number to the first quote", async () => {
    const first = await rfq.upload();
    await postWebhook(first);
    await runImport();
    const second = await rfq.upload({ receiptNumber: first.receiptNumber });
    await postWebhook(second);
    const run = await runImport();
    expect(run?.job.data.receiptKey).toBe(second.receiptKey);
    expect(await quotesFor(first)).toHaveLength(1);
    expect((await ledgerFor(second))?.status).not.toBe("completed");
    expect(await intakeObjects(second)).toContain(second.receiptKey);
  });

  it.fails("BUG: a request that reuses a receipt number disappears without a trace staff can see", async () => {
    const first = await rfq.upload();
    await postWebhook(first);
    await runImport();
    const second = await rfq.upload({ receiptNumber: first.receiptNumber });
    await postWebhook(second);
    await runImport();
    expect(await failureItemFor(second)).toMatchObject({ status: "active", type: "rfq_import_failure" });
  });

  it.fails("BUG: \"Retry now\" on an imported request whose cleanup is pending turns it into a failed import", async () => {
    const submission = await rfq.upload();
    // A first attempt fails on a storage hiccup, which leaves the Action Item open.
    const receipt = breakIntake("get", `/${submission.receiptKey}`);
    await postWebhook(submission);
    await runImport();
    expect(await ledgerFor(submission)).toMatchObject({ status: "retry_scheduled" });
    receipt.repair();

    // The second one creates the quote but cannot empty the drop box.
    const cleanup = breakCleanup();
    await retryRfqIntakeSubmission(submission.receiptKey, admin);
    await runImport();
    const [quote] = await quotesFor(submission);
    expect(await ledgerFor(submission)).toMatchObject({ status: "cleanup_pending", quoteId: quote.id });
    cleanup.repair();

    const item = await failureItemFor(submission);
    await retryActionItemNow(item.id, admin).catch(() => {}); // refusing would be fine too
    await runImport();
    expect((await ledgerFor(submission)).status).toMatch(/^(completed|cleanup_pending)$/);
  });
});

describe("retrying from the submissions page", () => {
  it.each([
    ["an ordinary user", { role: "User" as const }, "permanent_failure", 403],
    ["a request that is already being imported", { role: "Admin" as const }, "processing", 409],
    ["a completed request", { role: "Dev" as const }, "completed", 409],
  ])("is refused for %s", async (_case, actor, status, expected) => {
    const submission = await rfq.upload();
    await sendRfqImportJob({ receiptKey: submission.receiptKey });
    await runImport();
    await db
      .update(rfqImportLedger)
      .set({ status: status as "processing" })
      .where(eq(rfqImportLedger.receiptKey, submission.receiptKey));
    await expect(retryRfqIntakeSubmission(submission.receiptKey, actor)).rejects.toMatchObject({ status: expected });
    expect((await ledgerFor(submission)).status).toBe(status);
  });

  it("answers 404 for an unknown request", async () => {
    await expect(
      retryRfqIntakeSubmission(`intake/${randomUUID()}/meta/receipt.json`, admin),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("lists requests by status, newest first, a page at a time", async () => {
    const rows = Array.from({ length: 27 }, (_, index) => ({ sessionId: randomUUID(), index }));
    await db.insert(rfqImportLedger).values(
      rows.map(({ sessionId, index }) => ({
        sessionId,
        receiptKey: rfq.track({
          sessionId,
          receiptKey: `intake/${sessionId}/meta/receipt.json`,
          receiptNumber: `LIST-${sessionId}`,
          email: "nobody@navy.example",
          cadKey: "",
          drawingKey: "",
        }).receiptKey,
        receiptNumber: index === 0 ? null : `LIST-${sessionId}`,
        status: "permanent_failure" as const,
        createdAt: new Date(Date.UTC(2090, 0, 1, 0, index)),
      })),
    );
    const first = await listRfqIntakeSubmissions({ status: "failed", page: 1 });
    expect(first.rows).toHaveLength(25);
    expect(first.rows[0]).toMatchObject({ displayId: `LIST-${rows[26].sessionId}`, canRetry: true });
    const second = await listRfqIntakeSubmissions({ status: "failed", page: 2 });
    expect(second.rows[1]).toMatchObject({ receiptNumber: null, displayId: rows[0].sessionId });

    expect((await listRfqIntakeSubmissions({ status: "failed", page: 999 })).page).toBe(first.totalPages);
    expect((await listRfqIntakeSubmissions({ status: "failed", page: Number.NaN })).page).toBe(1);
    const all = await listRfqIntakeSubmissions({ status: "all", page: 1 });
    const completed = await listRfqIntakeSubmissions({ status: "completed", page: 1 });
    const open = await listRfqIntakeSubmissions({ status: "in_progress", page: 1 });
    expect(completed.rows.every((row) => row.status === "completed" && !row.canRetry)).toBe(true);
    expect(first.total + completed.total + open.total).toBe(all.total);
  });
});

describe("telling another system about requests", () => {
  const captured: Array<Record<string, unknown>> = [];
  const receiver = (status = 200) => {
    captured.length = 0;
    services.use(
      http.post(HOOK, async ({ request }) => {
        captured.push((await request.json()) as Record<string, unknown>);
        return new HttpResponse(null, { status });
      }),
    );
  };

  it("announces the request and the quote it became", async () => {
    await setWebhookUrl(HOOK);
    receiver();
    const submission = await rfq.upload();
    await sendRfqImportJob({ receiptKey: submission.receiptKey });
    await runImport();
    const [quote] = await quotesFor(submission);
    await vi.waitFor(() => expect(captured).toHaveLength(2));
    expect(captured.find((event) => event.event === "rfq.received")).toMatchObject({
      data: { receiptNumber: submission.receiptNumber, sessionId: submission.sessionId },
    });
    expect(captured.find((event) => event.event === "rfq.imported")).toMatchObject({
      data: { quoteId: quote.id, quoteNumber: quote.quoteNumber, partCount: 1 },
    });
  });

  it.each([
    ["answers an error", () => receiver(500)],
    ["cannot be reached", () => services.use(http.post(HOOK, () => HttpResponse.error()))],
  ])("imports the request even when the receiver %s", async (_case, arrange) => {
    await setWebhookUrl(HOOK);
    arrange();
    const submission = await rfq.upload();
    await sendRfqImportJob({ receiptKey: submission.receiptKey });
    expect((await runImport())?.error).toBeNull();
    expect((await ledgerFor(submission)).status).toBe("completed");
    // The address can hold a secret path, so logs only ever name the host.
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("/rfq\"");
  });

  it("saves a checked address, shows it masked, and test-sends to it", async () => {
    expect(await getRfqWebhookSetting()).toEqual({ configured: false, maskedUrl: "" });
    expect(await sendRfqTestEvent()).toEqual({ ok: false, error: "Enter or save a webhook URL first" });
    expect(await saveRfqWebhookSetting("ftp://hooks.example", "dev")).toMatchObject({ ok: false });
    expect(await getRfqWebhookSetting()).toMatchObject({ configured: false });

    expect(await saveRfqWebhookSetting(` ${HOOK} `, "dev")).toEqual({ ok: true, maskedUrl: "https://hooks.example" });
    expect(await getRfqWebhookSetting()).toEqual({ configured: true, maskedUrl: "https://hooks.example" });
    receiver();
    expect(await sendRfqTestEvent()).toEqual({ ok: true, status: 200 });
    expect(captured).toMatchObject([{ event: "rfq.test", data: { test: true } }]);

    expect(await saveRfqWebhookSetting("", "dev")).toMatchObject({ ok: true });
    expect(await getRfqWebhookSetting()).toMatchObject({ configured: false });
  });
});

describe("receipt pointers", () => {
  it("ignores a receipt whose contents point at another session", async () => {
    const victim = await rfq.upload();
    const attacker = await rfq.upload();
    await putIntakeObject(attacker.receiptKey, { ...receiptFor(attacker), manifest_key: receiptFor(victim).manifest_key });
    await sendRfqImportJob({ receiptKey: attacker.receiptKey });
    await runImport();
    expect(await quotesFor(attacker)).toEqual([]);
    expect(await ledgerFor(attacker)).toMatchObject({ status: "permanent_failure" });
    expect(await intakeObjects(victim)).toContain(victim.receiptKey);
  });
});
