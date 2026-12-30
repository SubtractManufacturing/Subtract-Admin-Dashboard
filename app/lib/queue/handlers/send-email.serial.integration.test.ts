import "~/test/route-stage";
/**
 * The send-email job against a real queue, real rows and a mocked Postmark:
 * what the customer receives, how often, and what staff see afterwards.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { eventLogs, quotes, sentEmailAttachments } from "~/lib/db/schema";
import { endOfAppCalendarDay } from "~/lib/business-days";
import { enqueueOutboundUserEmail } from "~/lib/email/enqueue-outbound-email.server";
import { quoteSendEmailHandler } from "~/lib/email/handlers/quote-send-email.server";
import * as gate from "~/lib/organizations/gate.server";
import { uploadFile } from "~/lib/s3.server";
import { quoteEmailLockReason } from "~/lib/sent-emails.server";
import { emailEntities, emailsFor, ownEmailConfig, reloadEmail, seedSender } from "~/test/email-fixtures";
import { mockServices } from "~/test/mocks/server";
import { backendPid, waitUntilBlocking } from "~/test/quotes-fixtures";
import { useQueue as testQueue } from "~/test/queue-harness";
import { sendEmailJob } from "../producer.server";
import { QUEUES, SEND_EMAIL_OPTIONS, type SendEmailPayload } from "../types";
import { handleSendEmail } from "./send-email";

vi.hoisted(() => {
  process.env.POSTMARK_SERVER_TOKEN = "test-token";
  delete process.env.POSTMARK_MESSAGE_STREAM;
});

const POSTMARK_URL = "https://api.postmarkapp.com/email";
const services = mockServices();
const config = ownEmailConfig();
const seed = emailEntities();
const queue = testQueue(QUEUES.SEND_EMAIL);

const sent = () => services.calls("postmark").map((call) => call.body as Record<string, unknown>);
const runDue = () => queue.runDue<SendEmailPayload>(QUEUES.SEND_EMAIL, handleSendEmail);

/** Lets every retry pg-boss allows happen, one after the other. */
async function runUntilIdle() {
  let runs = 0;
  while (runs < 20) {
    await queue.skipDelay(QUEUES.SEND_EMAIL);
    if (!(await runDue())) return runs;
    runs += 1;
  }
  throw new Error("the job never settled");
}

/** Every Postmark attempt gets this status; returns how many were made. */
function postmarkAnswers(...statuses: number[]) {
  const attempts = { count: 0 };
  services.use(
    http.post(POSTMARK_URL, () => {
      const status = statuses[Math.min(attempts.count, statuses.length - 1)];
      attempts.count += 1;
      return status === 200
        ? HttpResponse.json({ MessageID: `pm-${attempts.count}` })
        : HttpResponse.json({ Message: "simulated" }, { status });
    }),
  );
  return attempts;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await queue.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("sending a quote", () => {
  it("goes from the staff click, through the worker, to the customer's inbox and the quote timeline", async () => {
    await config.createTemplate("quote_send", {
      subjectTemplate: "Quote {{quoteNumber}}",
      bodyCopy: { body: "Hi {{customerName}}, your total is {{total}}." },
    });
    await config.setSetting("outbound_global_bcc", "archive@subtract.example");
    const quote = await seed.quote({ total: "1234.50" });

    const result = await enqueueOutboundUserEmail({
      auth: await seedSender(),
      contextKey: "quote_send",
      entityType: "quote",
      entityId: quote.entityId,
      subject: "",
      cc: "purchasing@acme.example",
      attachmentIds: [],
      idempotencyKey: randomUUID(),
    });
    expect(result).toEqual({ ok: true, delivery: "queued" });
    expect(sent()).toHaveLength(0);

    const worker = await queue
      .boss()
      .work<SendEmailPayload>(QUEUES.SEND_EMAIL, { batchSize: 1, pollingIntervalSeconds: 0.5 }, handleSendEmail);
    await vi.waitFor(
      async () => expect((await emailsFor("quote", quote.id)).map((row) => row.status)).toEqual(["sent"]),
      { timeout: 10_000, interval: 50 },
    );
    await vi.waitFor(async () =>
      expect((await queue.jobs(QUEUES.SEND_EMAIL)).map((job) => job.state)).toEqual(["completed"]),
      { timeout: 10_000, interval: 50 },
    );
    await queue.boss().offWork(QUEUES.SEND_EMAIL, { id: worker });

    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({
      To: quote.customerEmail,
      Cc: "purchasing@acme.example",
      Bcc: "archive@subtract.example",
      Subject: `Quote ${quote.quoteNumber}`,
      ReplyTo: "sales@subtract.example",
    });
    expect(sent()[0].HtmlBody).toContain("Hi Acme Robotics, your total is $1,234.50.");
    expect(sent()[0].TextBody).toContain("Hi Acme Robotics, your total is $1,234.50.");

    const [row] = await emailsFor("quote", quote.id);
    expect(row.providerMessageId).toMatch(/^postmark_test_/);
    expect(row.sentAt).toBeInstanceOf(Date);
    const [after] = await db.select({ status: quotes.status }).from(quotes).where(eq(quotes.id, quote.id));
    expect(after.status).toBe("Sent");
    const events = await db.select().from(eventLogs).where(eq(eventLogs.entityId, quote.entityId));
    expect(events.map((event) => event.eventType)).toContain("quote_email_sent");
  });

  it("holds the message for the configured delay", async () => {
    await config.setSetting("outbound_delay_minutes", "10");
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    await enqueueOutboundUserEmail({
      auth: await seedSender(),
      contextKey: "quote_send",
      entityType: "quote",
      entityId: quote.entityId,
      subject: "",
      cc: "",
      attachmentIds: [],
      idempotencyKey: randomUUID(),
    });

    expect(await runDue()).toBeNull();
    const [job] = await queue.jobs(QUEUES.SEND_EMAIL);
    expect(job.startAfter.getTime() - job.createdOn.getTime()).toBeCloseTo(10 * 60_000, -4);

    await queue.skipDelay(QUEUES.SEND_EMAIL);
    await runDue();
    expect(sent()).toHaveLength(1);
  });
});

describe("exactly one email", () => {
  it("does not send again when the queue delivers the same job twice", async () => {
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });
    await sendEmailJob({ sentEmailId: email.id });
    expect(await runUntilIdle()).toBe(2);
    expect(sent()).toHaveLength(1);
    expect((await reloadEmail(email.id)).status).toBe("sent");
  });

  it("lets only one of two workers that pick up the message at once send it", async () => {
    const email = await seed.email();
    const job = { data: { sentEmailId: email.id } } as Parameters<typeof handleSendEmail>[0][number];
    // The loser may also step back with an error, which only means "look again later".
    await Promise.allSettled([handleSendEmail([job]), handleSendEmail([job])]);
    expect(sent()).toHaveLength(1);
  });

  it.each(["pending_approval", "rejected", "failed", "bounced"] as const)(
    "never sends a message that is %s",
    async (status) => {
      const email = await seed.email({ status });
      await sendEmailJob({ sentEmailId: email.id });
      await runDue();
      expect(sent()).toHaveLength(0);
      expect((await reloadEmail(email.id)).status).toBe(status);
    },
  );

  it("marks the quote Sent before its email stops holding the prices", async () => {
    const quote = await seed.quote();
    const email = await seed.email({ contextKey: "quote_send", entityType: "quote", entityId: quote.entityId, quoteId: quote.id });
    await sendEmailJob({ sentEmailId: email.id });
    let running!: ReturnType<typeof runUntilIdle>;
    await db.transaction(async (tx) => {
      await tx.select().from(quotes).where(eq(quotes.id, quote.id)).for("update");
      running = runUntilIdle();
      await waitUntilBlocking(await backendPid(tx));
      expect((await reloadEmail(email.id)).status).toBe("sending");
    });
    await running;
    expect((await reloadEmail(email.id)).status).toBe("sent");
    expect((await db.select().from(quotes).where(eq(quotes.id, quote.id)))[0].status).toBe("Sent");
  });

  it("marks the quote Sent on a retry, without a second email, when the first try fails", async () => {
    const quote = await seed.quote();
    const queuedAt = new Date(Date.now() - 24 * 60 * 60_000);
    const email = await seed.email({ contextKey: "quote_send", entityType: "quote", entityId: quote.entityId, quoteId: quote.id, createdAt: queuedAt });
    await sendEmailJob({ sentEmailId: email.id });
    vi.spyOn(quoteSendEmailHandler, "afterAccepted").mockRejectedValueOnce(new Error("connection lost"));
    expect((await runDue())?.error?.message).toBe("connection lost");
    expect(await quoteEmailLockReason(quote.id)).toMatch(/about to be sent/);

    await runUntilIdle();
    expect(sent()).toHaveLength(1);
    expect((await reloadEmail(email.id)).status).toBe("sent");
    const [after] = await db.select().from(quotes).where(eq(quotes.id, quote.id));
    // Valid as long as the message said when it was written.
    expect(after).toMatchObject({ status: "Sent", validUntil: endOfAppCalendarDay(queuedAt, after.expirationDays || 14) });
  });

  it("does not send a quote email that no longer holds the quote's prices", async () => {
    const quote = await seed.quote();
    const email = await seed.email({
      contextKey: "quote_send", entityType: "quote", entityId: quote.entityId, quoteId: quote.id,
      createdAt: new Date(Date.now() - 49 * 60 * 60_000),
    });
    // Waiting out maintenance must not make it look new.
    vi.spyOn(gate, "trafficOpen").mockResolvedValueOnce(false);
    await sendEmailJob({ sentEmailId: email.id });
    await runDue();
    expect(await quoteEmailLockReason(quote.id)).toBeNull();
    await runUntilIdle();
    expect(sent()).toHaveLength(0);
    expect(await reloadEmail(email.id)).toMatchObject({ status: "failed", errorMessage: expect.stringMatching(/Not sent/) });
  });

  it("keeps the message sent when updating the quote afterwards fails", async () => {
    const email = await seed.email({ contextKey: "quote_send", entityType: "quote", entityId: "not-a-quote" });
    await sendEmailJob({ sentEmailId: email.id });
    await runUntilIdle();
    expect(sent()).toHaveLength(1);
    expect((await reloadEmail(email.id)).status).toBe("sent");
  });

  it("sends a message once when its context is unknown", async () => {
    const email = await seed.email({ contextKey: "context_from_an_older_release" });
    await sendEmailJob({ sentEmailId: email.id });
    await runUntilIdle();
    expect(sent()).toHaveLength(1);
  });
});

describe("when Postmark fails", () => {
  it("retries a temporary failure and delivers once", async () => {
    const attempts = postmarkAnswers(503, 429, 200);
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });

    expect((await runDue())?.error?.message).toMatch(/503/);
    expect(await reloadEmail(email.id)).toMatchObject({
      status: "queued",
      errorMessage: expect.stringContaining("503"),
      sentAt: null,
    });
    expect(await runDue()).toBeNull(); // the retry waits for its backoff

    await runUntilIdle();
    expect(attempts.count).toBe(3);
    expect(await reloadEmail(email.id)).toMatchObject({ status: "sent", providerMessageId: "pm-3" });
  });

  it("clears the error of an earlier attempt once the message is delivered", async () => {
    postmarkAnswers(503, 200);
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });
    await runUntilIdle();
    expect(await reloadEmail(email.id)).toMatchObject({ status: "sent", errorMessage: null });
  });

  it("marks a rejected recipient failed, with the reason, and does not retry", async () => {
    const email = await seed.email({ toAddresses: ["gone@bounce.example"] });
    await sendEmailJob({ sentEmailId: email.id });
    expect(await runUntilIdle()).toBe(1);
    expect(sent()).toHaveLength(1);
    expect(await reloadEmail(email.id)).toMatchObject({
      status: "failed",
      errorMessage: expect.stringContaining("Recipient is inactive"),
      providerMessageId: null,
    });
  });

  it("gives up after the configured number of retries", async () => {
    const attempts = postmarkAnswers(500);
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });
    await runUntilIdle();
    expect(attempts.count).toBe(SEND_EMAIL_OPTIONS.retryLimit + 1);
    expect((await queue.jobs(QUEUES.SEND_EMAIL)).map((job) => job.state)).toEqual(["failed"]);
  });

  it("marks a message that ran out of retries as failed", async () => {
    postmarkAnswers(500);
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });
    await runUntilIdle();
    expect((await reloadEmail(email.id)).status).toBe("failed");
  });

  it("does not leave a message whose worker died mid-send \"sending\" for ever", async () => {
    const email = await seed.email({ status: "sending" });
    await sendEmailJob({ sentEmailId: email.id }); // pg-boss redelivers the expired job
    await runUntilIdle();
    expect((await reloadEmail(email.id)).status).not.toBe("sending");
  });

  it("reports a message a dead worker left behind to staff, without sending it again", async () => {
    const email = await seed.email({ status: "sending", updatedAt: new Date(Date.now() - 16 * 60_000) });
    await sendEmailJob({ sentEmailId: email.id });
    expect((await runDue())?.error).toBeNull();
    expect(await reloadEmail(email.id)).toMatchObject({
      status: "failed",
      errorMessage: expect.stringMatching(/could not confirm whether this email was delivered/),
    });
    expect(sent()).toHaveLength(0);
  });

  it("leaves a message alone while another worker may still be sending it", async () => {
    const email = await seed.email({ status: "sending" });
    await sendEmailJob({ sentEmailId: email.id });
    expect((await runDue())?.error?.message).toMatch(/earlier attempt/);
    expect((await reloadEmail(email.id)).status).toBe("sending");
  });

  it.each([
    ["the connection drops", () => HttpResponse.error()],
    ["a gateway in front of Postmark gives up", () => new HttpResponse(null, { status: 504 })],
  ])("does not send again when %s, because Postmark may have the message", async (_case, answer) => {
    let attempts = 0;
    services.use(
      http.post(POSTMARK_URL, () => {
        attempts += 1;
        return answer();
      }),
    );
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });
    await runUntilIdle();
    expect(attempts).toBe(1);
    expect(await reloadEmail(email.id)).toMatchObject({
      status: "failed",
      errorMessage: expect.stringMatching(/could not confirm whether this email was delivered/),
    });
  });

  it("counts an accepted message as sent even when Postmark's answer is unreadable", async () => {
    services.use(http.post(POSTMARK_URL, () => new HttpResponse("<html>")));
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });
    expect(await runUntilIdle()).toBe(1);
    expect(await reloadEmail(email.id)).toMatchObject({ status: "sent", providerMessageId: null, errorMessage: null });
  });

  it("does not send again when the accepted message could not be recorded", async () => {
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });
    const update = db.update.bind(db);
    vi.spyOn(db, "update")
      .mockImplementationOnce(update)
      .mockImplementationOnce(() => {
        throw new Error("connection lost");
      });
    expect((await runDue())?.error?.message).toBe("connection lost");
    await runUntilIdle();
    expect(sent()).toHaveLength(1);
    expect(await reloadEmail(email.id)).toMatchObject({ status: "failed", errorMessage: expect.stringMatching(/could not confirm/) });
  });

  it("tells staff when a message ran out of retries during maintenance", async () => {
    vi.spyOn(gate, "trafficOpen").mockResolvedValue(false);
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });
    await runDue();
    expect((await reloadEmail(email.id)).status).toBe("queued");
    await runUntilIdle();
    expect(sent()).toHaveLength(0);
    expect(await reloadEmail(email.id)).toMatchObject({ status: "failed", errorMessage: expect.stringMatching(/Maintenance/) });
  });
});

describe("what the worker checks before sending", () => {
  it("fails the message, unsent, when email was switched off after it was queued", async () => {
    const email = await seed.email();
    await sendEmailJob({ sentEmailId: email.id });
    await config.setOutboundEnabled(false);
    expect((await runDue())?.error).toBeNull();
    expect(sent()).toHaveLength(0);
    expect(await reloadEmail(email.id)).toMatchObject({
      status: "failed",
      errorMessage: "Outbound email is disabled by feature flag",
    });
  });

  it("reports a job for a message that does not exist", async () => {
    await sendEmailJob({ sentEmailId: 2_000_000_000 });
    expect((await runDue())?.error?.message).toMatch(/2000000000 not found/);
  });

  it("sends only to the override address stored with the message", async () => {
    const email = await seed.email({
      ccAddresses: ["boss@acme.example"],
      recipientOverride: "qa@subtract.example",
    });
    await handleSendEmail([{ data: { sentEmailId: email.id } } as never]);
    expect(sent()[0]).toMatchObject({ To: "qa@subtract.example" });
    expect(sent()[0]).not.toHaveProperty("Cc");
    expect((await reloadEmail(email.id)).toAddresses).toEqual(["buyer@acme.example"]);
  });
});

describe("attachments", () => {
  it("delivers the stored file, byte for byte", async () => {
    const file = await seed.file({ fileName: "Q-77.pdf" });
    await uploadFile({ key: file.s3Key, buffer: Buffer.from("%PDF-1.4 é"), contentType: "application/pdf", fileName: "Q-77.pdf" });
    const email = await seed.email();
    await db.insert(sentEmailAttachments).values({ sentEmailId: email.id, attachmentId: file.id });
    await sendEmailJob({ sentEmailId: email.id });
    expect((await runDue())?.error).toBeNull();
    const [attachment] = sent()[0].Attachments as Array<{ Name: string; Content: string; ContentType: string }>;
    expect(attachment).toMatchObject({ Name: "Q-77.pdf", ContentType: "application/pdf" });
    expect(Buffer.from(attachment.Content, "base64").toString()).toBe("%PDF-1.4 é");
  });

  it("does not send the email without a file that is missing from storage", async () => {
    const file = await seed.file();
    const email = await seed.email();
    await db.insert(sentEmailAttachments).values({ sentEmailId: email.id, attachmentId: file.id });
    await sendEmailJob({ sentEmailId: email.id });
    expect((await runDue())?.error).toBeInstanceOf(Error);
    expect(sent()).toHaveLength(0);
    expect((await reloadEmail(email.id)).status).toBe("queued");
  });
});
