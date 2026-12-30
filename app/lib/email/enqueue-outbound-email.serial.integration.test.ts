import "~/test/unlocked-stage";
/**
 * Queueing an outbound email with real templates, settings, quotes and orders:
 * who it is addressed to, what is refused, and that one click is one message.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import postgres from "postgres";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { emailTemplates, eventLogs, quoteLineItems, quotes, sentEmailAttachments, sentEmails } from "~/lib/db/schema";
import type { QuoteCreationMetadataV1 } from "~/lib/quotes/creation-metadata";
import { QUEUES } from "~/lib/queue/types";
import { createQuoteLineItem } from "~/lib/quotes";
import { quoteEmailLockReason } from "~/lib/sent-emails.server";
import { emailEntities, emailsFor, ownEmailConfig, seedSender } from "~/test/email-fixtures";
import { mockServices } from "~/test/mocks/server";
import { useQueue as testQueue } from "~/test/queue-harness";
import { backendPid, waitUntilBlocking } from "~/test/quotes-fixtures";
import {
  enqueueOutboundSystemEmail,
  enqueueOutboundUserEmail,
  type EnqueueOutboundEmailInput,
} from "./enqueue-outbound-email.server";
import {
  enqueueQuoteReceivedUserEmail,
  getLastQuoteReceivedSend,
  tryEnqueueQuoteReceivedAutoEmail,
} from "./enqueue-quote-received-email.server";
import {
  getQuoteReceivedEmailReadiness,
  loadManualQuoteReceivedEmailUiState,
} from "./quote-received-email-readiness.server";

mockServices();
const config = ownEmailConfig();
const seed = emailEntities();
const queue = testQueue(QUEUES.SEND_EMAIL);

type Quote = Awaited<ReturnType<typeof seed.quote>>;
type Order = Awaited<ReturnType<typeof seed.order>>;

async function quoteInput(quote: Quote, overrides: Partial<EnqueueOutboundEmailInput> = {}): Promise<EnqueueOutboundEmailInput> {
  return {
    auth: overrides.auth ?? (await seedSender()),
    contextKey: "quote_send",
    entityType: "quote",
    entityId: quote.entityId,
    subject: "",
    cc: "",
    attachmentIds: [],
    idempotencyKey: randomUUID(),
    ...overrides,
  };
}

const orderInput = async (order: Order, overrides: Partial<EnqueueOutboundEmailInput> = {}) => ({
  ...(await quoteInput(order as unknown as Quote, overrides)),
  contextKey: "order_confirmation" as const,
  entityType: "order" as const,
});

const eventTypes = async (quote: Quote) =>
  (await db.select().from(eventLogs).where(and(eq(eventLogs.entityType, "quote"), eq(eventLogs.entityId, quote.entityId)))).map(
    (event) => event.eventType,
  );
const queuedIds = async () =>
  (await queue.jobs<{ sentEmailId: number }>(QUEUES.SEND_EMAIL)).map((job) => job.data.sentEmailId);

/**
 * Holds every insert into sent_emails until `writers` of them are waiting, so
 * requests that raced past the checks really do collide.
 */
async function whileInsertsCollide<T>(writers: number, run: () => Promise<T>): Promise<T> {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    let pending!: Promise<T>;
    await client.begin(async (transaction) => {
      const tx = transaction as unknown as postgres.Sql;
      await tx`lock table sent_emails in share row exclusive mode`;
      pending = run();
      pending.catch(() => {});
      await vi.waitFor(
        async () => {
          const [{ waiting }] = await tx`
            select count(*)::int as waiting from pg_locks
            where relation = 'sent_emails'::regclass and not granted`;
          expect(waiting).toBe(writers);
        },
        { timeout: 10_000, interval: 20 },
      );
    });
    return await pending;
  } finally {
    await client.end();
  }
}

beforeEach(async () => {
  await queue.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("queueing a quote email", () => {
  it("stores the resolved message for the customer and queues exactly that message", async () => {
    await config.setSnippet("default_signature", "The Subtract team");
    await config.createTemplate("quote_send", {
      subjectTemplate: "Quote {{quoteNumber}}",
      bodyCopy: { body: "Hi {{customerName}} from {{userName}}. {{default_signature}}" },
    });
    const quote = await seed.quote();
    const auth = await seedSender("Sam Sender");
    await expect(enqueueOutboundUserEmail(await quoteInput(quote, { auth }))).resolves.toEqual({
      ok: true,
      delivery: "queued",
    });

    const [row] = await emailsFor("quote", quote.id);
    expect(row).toMatchObject({
      status: "queued",
      quoteId: quote.id,
      toAddresses: [quote.customerEmail],
      ccAddresses: null,
      recipientOverride: null,
      subject: `Quote ${quote.quoteNumber}`,
      source: "user",
      sentByUserId: auth.user.id,
      sentByUserEmail: auth.user.email,
    });
    expect(row.htmlBody).toContain("Hi Acme Robotics from Sam Sender. The Subtract team");
    expect(await queuedIds()).toEqual([row.id]);
  });

  it("copies in the address staff typed, and only that one", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    await enqueueOutboundUserEmail(await quoteInput(quote, { cc: "  boss@acme.example " }));
    expect((await emailsFor("quote", quote.id))[0]).toMatchObject({
      toAddresses: [quote.customerEmail],
      ccAddresses: ["boss@acme.example"],
    });
  });

  it("records the override address so a test environment never writes to customers", async () => {
    await config.setSetting("recipient_override", "qa@subtract.example");
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    await enqueueOutboundUserEmail(await quoteInput(quote));
    expect((await emailsFor("quote", quote.id))[0].recipientOverride).toBe("qa@subtract.example");
  });

  it("with approval on, queues nothing, marks the quote Sent and tells staff it is waiting", async () => {
    await config.setSetting("outbound_approval_required", "true");
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    await expect(enqueueOutboundUserEmail(await quoteInput(quote))).resolves.toEqual({
      ok: true,
      delivery: "awaiting_approval",
    });
    expect((await emailsFor("quote", quote.id)).map((row) => row.status)).toEqual(["pending_approval"]);
    expect(await queuedIds()).toEqual([]);
    const [after] = await db.select({ status: quotes.status }).from(quotes).where(eq(quotes.id, quote.id));
    expect(after.status).toBe("Sent");
    expect(await eventTypes(quote)).toContain("quote_email_awaiting_approval");
  });

  it.each<[string, Partial<typeof quotes.$inferInsert>, { email?: string | null }, RegExp]>([
    ["already sent", { status: "Sent" }, {}, /must be RFQ or Draft/],
    ["accepted", { status: "Accepted" }, {}, /must be RFQ or Draft/],
    ["for a customer without an email address", {}, { email: null }, /no email address/],
  ])("refuses a quote that is %s", async (_case, quoteOverrides, customer, message) => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote(quoteOverrides, customer);
    await expect(enqueueOutboundUserEmail(await quoteInput(quote))).resolves.toMatchObject({
      ok: false,
      status: 400,
      error: expect.stringMatching(message),
    });
    expect(await emailsFor("quote", quote.id)).toEqual([]);
  });

  it.each([
    ["an unknown quote", { entityId: "2000000000" }, /not found/],
    ["a malformed quote id", { entityId: "abc" }, /Invalid quote id/],
    ["a cc that smuggles a header", { cc: "a@b.example\r\nBcc: spy@evil.example" }, /Invalid subject or header/],
    ["the order template on a quote", { contextKey: "order_confirmation" as const }, /requires entity type order/],
    ["an order under the quote context", { entityType: "order" as const }, /quote_send requires entity type quote/],
    [
      "an order under the acknowledgment context",
      { contextKey: "quote_auto_created" as const, entityType: "order" as const },
      /quote received email requires entity type quote/,
    ],
  ])("refuses %s", async (_case, overrides, message) => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    await expect(enqueueOutboundUserEmail(await quoteInput(quote, overrides))).resolves.toMatchObject({
      ok: false,
      status: 400,
      error: expect.stringMatching(message),
    });
    expect(await emailsFor("quote", quote.id)).toEqual([]);
  });

  it("keeps the prices it offers until it has gone out or failed", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    const addLine = () => createQuoteLineItem(quote.id, { name: "Rush", quantity: 1, unitPrice: 100 });
    expect(await enqueueOutboundUserEmail(await quoteInput(quote))).toMatchObject({ ok: true });
    expect(await addLine()).toBeNull();
    expect(await quoteEmailLockReason(quote.id)).toMatch(/about to be sent/);

    // Left behind by an older release: it is not going out any more.
    await db.update(sentEmails).set({ updatedAt: new Date("2026-01-01") }).where(eq(sentEmails.entityId, quote.entityId));
    expect(await quoteEmailLockReason(quote.id)).toBeNull();
    await db.update(sentEmails).set({ status: "failed", updatedAt: new Date() }).where(eq(sentEmails.entityId, quote.entityId));
    expect(await addLine()).not.toBeNull();
    await db.delete(quoteLineItems).where(eq(quoteLineItems.quoteId, quote.id));
  });

  it("is refused when the price changes while it is being written", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    const input = await quoteInput(quote);
    let sending!: ReturnType<typeof enqueueOutboundUserEmail>;
    await db.transaction(async (tx) => {
      await tx.update(quotes).set({ total: "200.00" }).where(eq(quotes.id, quote.id));
      sending = enqueueOutboundUserEmail(input);
      await waitUntilBlocking(await backendPid(tx));
    });
    expect(await sending).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/prices changed/) });
    expect(await queuedIds()).toEqual([]);
  });

  it("asks staff to configure a template when there is none", async () => {
    const quote = await seed.quote();
    await expect(enqueueOutboundUserEmail(await quoteInput(quote))).resolves.toMatchObject({
      ok: false,
      status: 400,
      error: expect.stringMatching(/Admin → Email/),
    });
  });
});

describe("attachments", () => {
  it("links the quote's own files to the message", async () => {
    await config.createTemplate("quote_send", { requiredAttachmentDocumentKinds: ["quote"] });
    const quote = await seed.quote();
    const pdf = await seed.file({ documentKind: "quote" }, { quoteId: quote.id });
    await expect(enqueueOutboundUserEmail(await quoteInput(quote, { attachmentIds: [pdf.id] }))).resolves.toMatchObject({ ok: true });
    const [row] = await emailsFor("quote", quote.id);
    const linked = await db.select().from(sentEmailAttachments).where(eq(sentEmailAttachments.sentEmailId, row.id));
    expect(linked.map((link) => link.attachmentId)).toEqual([pdf.id]);
  });

  it("never sends another customer's file", async () => {
    await config.createTemplate("quote_send");
    await config.createTemplate("order_confirmation");
    const mine = await seed.quote();
    const theirs = await seed.quote();
    const order = await seed.order();
    const secret = await seed.file({}, { quoteId: theirs.id });
    const own = await seed.file({}, { quoteId: mine.id });
    for (const input of [
      await quoteInput(mine, { attachmentIds: [own.id, secret.id] }),
      await orderInput(order, { attachmentIds: [secret.id] }),
    ]) {
      await expect(enqueueOutboundUserEmail(input)).resolves.toEqual({
        ok: false,
        status: 400,
        error: "Invalid attachment selection",
      });
    }
    expect([...(await emailsFor("quote", mine.id)), ...(await emailsFor("order", order.id))]).toEqual([]);
  });

  it("requires the quote PDF when the template asks for it", async () => {
    await config.createTemplate("quote_send", { requiredAttachmentDocumentKinds: ["quote"] });
    const quote = await seed.quote();
    const drawing = await seed.file({ documentKind: null }, { quoteId: quote.id });
    await expect(enqueueOutboundUserEmail(await quoteInput(quote))).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/requires at least one attachment/),
    });
    await expect(enqueueOutboundUserEmail(await quoteInput(quote, { attachmentIds: [drawing.id] }))).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/requires a quote PDF attachment/),
    });
  });

  it("accepts 10 MB in total and refuses one byte more", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    const big = await seed.file({ fileSize: 10 * 1024 * 1024 - 1 }, { quoteId: quote.id });
    const one = await seed.file({ fileSize: 1 }, { quoteId: quote.id });
    const extra = await seed.file({ fileSize: 1 }, { quoteId: quote.id });
    await expect(
      enqueueOutboundUserEmail(await quoteInput(quote, { attachmentIds: [big.id, one.id, extra.id] })),
    ).resolves.toMatchObject({ ok: false, status: 400, error: expect.stringMatching(/10 MB/) });
    await expect(
      enqueueOutboundUserEmail(await quoteInput(quote, { attachmentIds: [big.id, one.id] })),
    ).resolves.toMatchObject({ ok: true });
  });
});

describe("one click, one email", () => {
  it.each([
    ["queued", 429],
    ["sending", 429],
    ["sent", 429],
    ["pending_approval", 429],
    ["failed", null],
    ["rejected", null],
  ] as const)("after a %s send a minute ago, a second one gets %s", async (status, refused) => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    await seed.email({ contextKey: "quote_send", entityType: "quote", entityId: quote.entityId, status });
    const result = await enqueueOutboundUserEmail(await quoteInput(quote));
    expect(result.ok ? null : result.status).toBe(refused);
  });

  it("allows a new send of the same quote once the minute has passed", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    await seed.email({
      contextKey: "quote_send",
      entityType: "quote",
      entityId: quote.entityId,
      status: "sent",
      createdAt: new Date(Date.now() - 61_000),
    });
    await expect(enqueueOutboundUserEmail(await quoteInput(quote))).resolves.toMatchObject({ ok: true });
  });

  it("does not let the acknowledgment hold back the priced quote", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    await seed.email({ contextKey: "quote_manual_created", entityType: "quote", entityId: quote.entityId, status: "sent" });
    await expect(enqueueOutboundUserEmail(await quoteInput(quote))).resolves.toMatchObject({ ok: true });
  });

  it("stops one person after ten messages in five minutes, and only that person", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    const auth = await seedSender();
    const history = { sentByUserId: auth.user.id, status: "sent" as const };
    await seed.email({ ...history, createdAt: new Date(Date.now() - 6 * 60_000) });
    for (let i = 0; i < 9; i += 1) await seed.email(history);
    await expect(enqueueOutboundUserEmail(await quoteInput(quote, { auth }))).resolves.toMatchObject({ ok: true });

    const next = await seed.quote();
    await expect(enqueueOutboundUserEmail(await quoteInput(next, { auth }))).resolves.toMatchObject({
      ok: false,
      status: 429,
      error: expect.stringMatching(/Too many emails/),
    });
    await expect(enqueueOutboundUserEmail(await quoteInput(next))).resolves.toMatchObject({ ok: true });
  });

  it("stores one message when a double click submits the same form twice at once", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    const input = await quoteInput(quote);
    // The other one waits for the quote.
    const results = await whileInsertsCollide(1, () =>
      Promise.allSettled([enqueueOutboundUserEmail(input), enqueueOutboundUserEmail(input)]),
    );
    expect(results.filter((result) => result.status === "fulfilled" && result.value.ok)).toHaveLength(1);
    const rows = await emailsFor("quote", quote.id);
    expect(rows).toHaveLength(1);
    expect(await queuedIds()).toEqual([rows[0].id]);
  });

  it("answers 409 Duplicate send request to a repeated idempotency key", async () => {
    await config.createTemplate("quote_send");
    const [first, second] = [await seed.quote(), await seed.quote()];
    const input = await quoteInput(first);
    await enqueueOutboundUserEmail(input);
    await expect(enqueueOutboundUserEmail({ ...input, entityId: second.entityId })).resolves.toEqual({
      ok: false,
      status: 409,
      error: "Duplicate send request",
    });
  });

  it("sends the customer one email when two people confirm the same order at the same moment", async () => {
    await config.createTemplate("order_confirmation");
    const order = await seed.order();
    const inputs = [await orderInput(order), await orderInput(order)];
    await whileInsertsCollide(2, () => Promise.allSettled(inputs.map((input) => enqueueOutboundUserEmail(input))));
    expect(await emailsFor("order", order.id)).toHaveLength(1);
  });

  it("tells staff the message was not sent when the queue refuses it", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    const send = vi.spyOn(PgBoss.prototype, "send").mockRejectedValueOnce(new Error("Connection terminated"));
    const result = await enqueueOutboundUserEmail(await quoteInput(quote));
    expect(send).toHaveBeenCalledOnce();
    const [row] = await emailsFor("quote", quote.id);
    // Either answer is honest; "queued" with no job behind it is not.
    expect(result.ok === false || row.status === "failed").toBe(true);
  });

  it("sends once when staff press Send again after the queue refused", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    const input = await quoteInput(quote);
    vi.spyOn(PgBoss.prototype, "send").mockRejectedValueOnce(new Error("Connection terminated"));
    await expect(enqueueOutboundUserEmail(input)).resolves.toMatchObject({
      ok: false,
      status: 503,
      error: expect.stringMatching(/could not be queued.*try again/i),
    });
    await expect(enqueueOutboundUserEmail(input)).resolves.toEqual({ ok: true, delivery: "queued" });
    const rows = await emailsFor("quote", quote.id);
    expect(rows).toHaveLength(1);
    expect(await queuedIds()).toEqual([rows[0].id]);
  });

  it("sends a quote once when two people press Send at the same moment", async () => {
    await config.createTemplate("quote_send");
    const quote = await seed.quote();
    const inputs = [await quoteInput(quote), await quoteInput(quote)];
    const results = await whileInsertsCollide(1, () => Promise.all(inputs.map((input) => enqueueOutboundUserEmail(input))));
    expect(results.filter((result) => !result.ok)).toMatchObject([{ status: 429 }]);
    expect(await emailsFor("quote", quote.id)).toHaveLength(1);
  });
});

describe("order confirmation", () => {
  it("goes to the order's customer", async () => {
    await config.createTemplate("order_confirmation", { subjectTemplate: "Order {{orderNumber}}" });
    const order = await seed.order();
    await expect(enqueueOutboundUserEmail(await orderInput(order))).resolves.toMatchObject({ ok: true });
    expect(await emailsFor("order", order.id)).toMatchObject([
      { toAddresses: [order.customerEmail], quoteId: null, subject: `Order ${order.orderNumber}` },
    ]);
  });

  it.each([
    ["sent", true],
    ["bounced", true],
    ["queued", true],
    ["pending_approval", true],
    ["failed", false],
    ["rejected", false],
  ] as const)("days after a %s confirmation, refuses another: %s", async (status, refused) => {
    await config.createTemplate("order_confirmation");
    const order = await seed.order();
    await seed.email({ entityId: order.entityId, status, createdAt: new Date("2026-01-05T12:00:00Z") });
    const result = await enqueueOutboundUserEmail(await orderInput(order));
    expect(result.ok).toBe(!refused);
  });

  it.each([
    ["an order that does not exist", async () => "2000000000", /Order not found/],
    ["a customer without an address", async () => (await seed.order({}, { email: null })).entityId, /no email address/],
  ])("refuses %s", async (_case, entityId, message) => {
    await config.createTemplate("order_confirmation");
    const result = await enqueueOutboundUserEmail({
      ...(await orderInput({ entityId: await entityId() } as Order)),
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(message) });
  });

  it("requires a document of the kind the template asks for", async () => {
    await config.createTemplate("order_confirmation", { requiredAttachmentDocumentKinds: ["purchase_order"] });
    const order = await seed.order();
    const file = await seed.file({ documentKind: "quote" }, { orderId: order.id });
    await expect(enqueueOutboundUserEmail(await orderInput(order))).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/at least one attachment/),
    });
    await expect(enqueueOutboundUserEmail(await orderInput(order, { attachmentIds: [file.id] }))).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/requires a purchase order attachment/i),
    });
  });
});

const wordpressMetadata = (contact: Partial<Record<string, string>> = {}): QuoteCreationMetadataV1 => ({
  version: 1,
  origin: "rfq_intake",
  ndaRequired: false,
  receiptNumber: `R-${randomUUID().slice(0, 8)}`,
  submittedAt: "2026-09-21T11:00:00+00:00",
  contact: {
    firstName: "Grace",
    lastName: "Hopper",
    company: "Navy",
    email: "grace@navy.example",
    phone: "",
    jobTitle: "",
    ...contact,
  },
  leadTimePreference: "",
  destinationPostalCode: "",
  requestedDeliveryDate: "",
  poNumber: "",
  referenceNumber: "",
});

describe("the automatic acknowledgment of a website request", () => {
  it("is written to the person who filled in the form, once, however often the import repeats", async () => {
    await config.createTemplate("quote_auto_created", {
      toTemplate: "{{submissionEmail}}",
      bodyCopy: { body: "Hi {{submissionFirstName}}" },
    });
    const quote = await seed.quote({ status: "RFQ", creationMetadata: wordpressMetadata() });
    await tryEnqueueQuoteReceivedAutoEmail(quote.id);
    await tryEnqueueQuoteReceivedAutoEmail(quote.id);
    const rows = await emailsFor("quote", quote.id);
    expect(rows).toMatchObject([
      { toAddresses: ["grace@navy.example"], source: "system", sentByUserId: "system", status: "queued" },
    ]);
    expect(await queuedIds()).toEqual([rows[0].id]);
  });

  it("stores one message even when two imports finish together", async () => {
    await config.createTemplate("quote_auto_created");
    const quote = await seed.quote({ status: "RFQ" });
    await whileInsertsCollide(2, () =>
      Promise.allSettled([tryEnqueueQuoteReceivedAutoEmail(quote.id), tryEnqueueQuoteReceivedAutoEmail(quote.id)]),
    );
    expect(await emailsFor("quote", quote.id)).toHaveLength(1);
  });

  it.each<[string, () => Promise<Quote>]>([
    ["email is switched off", async () => {
      await config.createTemplate("quote_auto_created");
      await config.setOutboundEnabled(false);
      return seed.quote();
    }],
    ["no template is assigned", () => seed.quote()],
    ["the quote is archived", async () => {
      await config.createTemplate("quote_auto_created");
      return seed.quote({ isArchived: true });
    }],
    ["the customer has no address", async () => {
      await config.createTemplate("quote_auto_created");
      return seed.quote({}, { email: null });
    }],
  ])("is quietly skipped when %s", async (_case, arrange) => {
    const quote = await arrange();
    await expect(tryEnqueueQuoteReceivedAutoEmail(quote.id)).resolves.toBeUndefined();
    expect(await emailsFor("quote", quote.id)).toEqual([]);
  });

  it("waits for approval when approval is on, and says so on the quote", async () => {
    await config.setSetting("outbound_approval_required", "true");
    await config.createTemplate("quote_auto_created");
    const quote = await seed.quote({ status: "RFQ" });
    await tryEnqueueQuoteReceivedAutoEmail(quote.id);
    expect((await emailsFor("quote", quote.id)).map((row) => row.status)).toEqual(["pending_approval"]);
    expect(await queuedIds()).toEqual([]);
    expect(await eventTypes(quote)).toContain("quote_received_email_awaiting_approval");
    const [after] = await db.select({ status: quotes.status }).from(quotes).where(eq(quotes.id, quote.id));
    expect(after.status).toBe("RFQ");
  });

  it("is left for staff to send when the queue refuses it, and then goes out once", async () => {
    await config.createTemplate("quote_auto_created", { toTemplate: "{{submissionEmail}}" });
    const quote = await seed.quote({ status: "RFQ", creationMetadata: wordpressMetadata() });
    vi.spyOn(PgBoss.prototype, "send").mockRejectedValueOnce(new Error("Connection terminated"));
    await tryEnqueueQuoteReceivedAutoEmail(quote.id);
    const [failed, ...others] = await emailsFor("quote", quote.id);
    expect(others).toEqual([]);
    expect(failed).toMatchObject({
      status: "failed",
      source: "system",
      quoteId: quote.id,
      toAddresses: ["grace@navy.example"],
      errorMessage: expect.stringMatching(/nothing was sent.*Open the quote/),
    });
    expect(await queuedIds()).toEqual([]);

    // Staff own it now: neither a repeated import nor a second one after their send adds a copy.
    await tryEnqueueQuoteReceivedAutoEmail(quote.id);
    expect(await queuedIds()).toEqual([]);
    await expect(
      enqueueQuoteReceivedUserEmail({ auth: await seedSender(), quoteId: quote.id, idempotencyKey: randomUUID() }),
    ).resolves.toEqual({ ok: true, delivery: "queued" });
    await tryEnqueueQuoteReceivedAutoEmail(quote.id);
    const rows = await emailsFor("quote", quote.id);
    expect(rows.map((row) => row.status)).toEqual(["failed", "queued"]);
    expect(await queuedIds()).toEqual([rows[1].id]);
  });

  it("never carries a script from the form into the message", async () => {
    await config.createTemplate("quote_auto_created", { bodyCopy: { body: "Hi {{submissionFirstName}}!" } });
    const quote = await seed.quote({
      status: "RFQ",
      creationMetadata: wordpressMetadata({ firstName: `<script>steal()</script><b onclick="x()">Grace</b>` }),
    });
    await tryEnqueueQuoteReceivedAutoEmail(quote.id);
    const [row] = await emailsFor("quote", quote.id);
    // Shown as the text it is, never as an element.
    expect(row.htmlBody).toContain("&lt;script&gt;steal()&lt;/script&gt;");
    expect(row.htmlBody).not.toMatch(/<script|<b\b/i);
  });

  it.each(["branded-markdown", "simple-markdown", "styled-quote"])(
    "shows text in angle brackets as typed, in every part of a %s message",
    async (layoutSlug) => {
      const body = "Part {{submissionCompany}} for {{submissionLastName}}";
      await config.createTemplate("quote_auto_created", {
        layoutSlug,
        subjectTemplate: "{{submissionCompany}} for {{submissionLastName}}",
        bodyCopy:
          layoutSlug === "styled-quote"
            ? { intro: body, cta: { buttonLabel: "", link: "" }, wrapUp: "Bye", footerNotice: "Footer" }
            : { body },
      });
      const quote = await seed.quote({
        status: "RFQ",
        creationMetadata: wordpressMetadata({ company: "Bracket, <REV A> plate &lt;b&gt;", lastName: "Smith <s@x.co>" }),
      });
      await tryEnqueueQuoteReceivedAutoEmail(quote.id);
      const [row] = await emailsFor("quote", quote.id);
      const typed = "Bracket, <REV A> plate &lt;b&gt; for Smith <s@x.co>";
      expect(row.subject).toBe(typed);
      expect(row.textBody).toContain(`Part ${typed}`);
      expect(row.htmlBody).toContain(
        "Part Bracket, &lt;REV A&gt; plate &amp;lt;b&amp;gt; for Smith &lt;s@x.co&gt;",
      );
    },
  );

  it.each([
    ["markdown", "[Claim your refund](https://evil.example)"],
    ["HTML", `<a href="https://evil.example">Claim your refund</a>`],
  ])("a name typed into the website form cannot put a stranger's link (%s) in an email we send", async (_kind, firstName) => {
    await config.createTemplate("quote_auto_created", {
      toTemplate: "{{submissionEmail}}",
      bodyCopy: { body: "Hi {{submissionFirstName}}, we got your request." },
    });
    const quote = await seed.quote({ status: "RFQ", creationMetadata: wordpressMetadata({ firstName }) });
    await tryEnqueueQuoteReceivedAutoEmail(quote.id);
    const [row] = await emailsFor("quote", quote.id);
    expect(row.toAddresses).toEqual(["grace@navy.example"]);
    expect(row.htmlBody).not.toContain(`href="https://evil.example"`);
  });

  it.each([
    "https://evil.example/refund",
    "www.evil.example",
    "evil.example",
    "<https://evil.example/refund>",
    `<a href="https://evil.example">evil.example</a>`,
  ])(
    "gives mail programs no address to turn into a link: %s",
    async (lastName) => {
      for (const layoutSlug of ["branded-markdown", "simple-markdown"]) {
        await config.createTemplate("quote_auto_created", { layoutSlug, bodyCopy: { body: "Hi {{submissionLastName}}." } });
        const quote = await seed.quote({ status: "RFQ", creationMetadata: wordpressMetadata({ lastName }) });
        await tryEnqueueQuoteReceivedAutoEmail(quote.id);
        const [row] = await emailsFor("quote", quote.id);
        for (const body of [row.htmlBody, row.textBody]) {
          expect(body).toContain("evil");
          expect(body).not.toMatch(/evil\.example|https:\/\/evil/);
        }
        await db.update(emailTemplates).set({ contextKey: null });
      }
    },
  );

  it("shows ordinary names exactly as typed, and keeps the template's own markup", async () => {
    await config.setSnippet("closing", "**{{submissionLastName}}**, see [our site](https://subtract.example)");
    await config.createTemplate("quote_auto_created", {
      subjectTemplate: "{{submissionCompany}} / {{submissionReferenceNumber}}",
      bodyCopy: {
        body: "# For {{submissionCompany}}\n\nHi **{{submissionFirstName}}** at `{{submissionCompany}}`, [open](https://app.example/r/{{submissionPoNumber}}).\n\n{{closing}}",
      },
    });
    const quote = await seed.quote({
      status: "RFQ",
      creationMetadata: {
        ...wordpressMetadata({ firstName: "Smith_Jones_ (US)", lastName: "1. *Ann* {{total}}", company: "O'Brien & Sons" }),
        poNumber: "PO_1-2",
        referenceNumber: "A\r\nBcc: spy@evil.example",
      },
    });
    await tryEnqueueQuoteReceivedAutoEmail(quote.id);
    const [row] = await emailsFor("quote", quote.id);
    expect(row.subject).toBe("O'Brien & Sons / A Bcc: spy@evil.example");
    expect(row.htmlBody).toContain("<strong>Smith_Jones_ (US)</strong> at <code>O'Brien &amp; Sons</code>");
    expect(row.htmlBody).toContain('href="https://app.example/r/PO_1-2"');
    expect(row.htmlBody).toContain("<strong>1. *Ann* {{total}}</strong>");
    expect(row.htmlBody).toContain('<a href="https://subtract.example">our site</a>');
    expect(row.textBody).toContain("FOR O'BRIEN & SONS");
    expect(row.textBody).toContain("Hi Smith_Jones_ (US) at O'Brien & Sons");
  });
});

describe("system email", () => {
  it.each([
    ["a bad idempotency key", { idempotencyKey: "nope" }],
    ["an unknown entity type", { entityType: "vendor" as never }],
    ["an unknown context", { contextKey: "nope" as never }],
    ["a header in the subject", { subject: "Hi\nBcc: spy@evil.example" }],
    ["an invalid quote", { entityId: "abc" }],
  ])("is refused with %s", async (_case, overrides) => {
    await config.createTemplate("quote_auto_created");
    const quote = await seed.quote();
    const result = await enqueueOutboundSystemEmail({
      contextKey: "quote_auto_created",
      entityType: "quote",
      entityId: quote.entityId,
      subject: "",
      cc: "",
      attachmentIds: [],
      idempotencyKey: randomUUID(),
      ...overrides,
    });
    expect(result.ok).toBe(false);
    expect(await emailsFor("quote", quote.id)).toEqual([]);
  });
});

describe("staff sending the acknowledgment by hand", () => {
  it("picks the template by how the quote was created", async () => {
    await config.createTemplate("quote_auto_created", { subjectTemplate: "From the website" });
    await config.createTemplate("quote_manual_created", { subjectTemplate: "From our desk" });
    const auth = await seedSender();
    const website = await seed.quote({ creationMetadata: wordpressMetadata() });
    const manual = await seed.quote();
    for (const quote of [website, manual]) {
      await enqueueQuoteReceivedUserEmail({ auth, quoteId: quote.id, idempotencyKey: randomUUID() });
    }
    expect((await emailsFor("quote", website.id))[0]).toMatchObject({ subject: "From the website", contextKey: "quote_auto_created" });
    expect((await emailsFor("quote", manual.id))[0]).toMatchObject({ subject: "From our desk", contextKey: "quote_manual_created" });
  });

  it("answers 404 for an unknown quote and 400 without a template", async () => {
    const auth = await seedSender();
    const quote = await seed.quote();
    await expect(
      enqueueQuoteReceivedUserEmail({ auth, quoteId: 2_000_000_000, idempotencyKey: randomUUID() }),
    ).resolves.toMatchObject({ ok: false, status: 404 });
    await expect(
      enqueueQuoteReceivedUserEmail({ auth, quoteId: quote.id, idempotencyKey: randomUUID() }),
    ).resolves.toMatchObject({ ok: false, status: 400 });
  });

  it("shows the latest send that still counts", async () => {
    const quote = await seed.quote();
    const base = { contextKey: "quote_manual_created", entityType: "quote" as const, entityId: quote.entityId };
    expect(await getLastQuoteReceivedSend(quote.id, "quote_manual_created")).toBeNull();
    await seed.email({ ...base, status: "sent", createdAt: new Date("2026-03-01T00:00:00Z") });
    const latest = await seed.email({ ...base, status: "sent", createdAt: new Date("2026-03-02T00:00:00Z") });
    await seed.email({ ...base, status: "failed", createdAt: new Date("2026-03-03T00:00:00Z") });
    await seed.email({ ...base, contextKey: "quote_send", createdAt: new Date("2026-03-04T00:00:00Z") });
    expect((await getLastQuoteReceivedSend(quote.id, "quote_manual_created"))?.id).toBe(latest.id);
  });

  it("tells staff why the button is disabled", async () => {
    const quote = await seed.quote();
    const archived = await seed.quote({ isArchived: true });
    const unreachable = await seed.quote({}, { email: null });
    const readiness = (id: number) => getQuoteReceivedEmailReadiness(id);

    expect(await readiness(2_000_000_000)).toMatchObject({ canSend: false, disabledReason: "Quote not found" });
    expect(await readiness(archived.id)).toMatchObject({ canSend: false, disabledReason: "Quote is archived" });
    expect(await readiness(quote.id)).toMatchObject({ canSend: false, disabledReason: expect.stringMatching(/No quote received/) });
    expect(await loadManualQuoteReceivedEmailUiState()).toEqual({
      outboundEmailEnabled: true,
      quoteManualReceivedTemplateConfigured: false,
    });

    await config.createTemplate("quote_manual_created");
    expect(await readiness(quote.id)).toMatchObject({ canSend: true, disabledReason: null, contextKey: "quote_manual_created" });
    expect(await readiness(unreachable.id)).toMatchObject({
      canSend: false,
      customerHasEmail: false,
      disabledReason: expect.stringMatching(/Recipient could not be resolved/),
    });

    await config.setOutboundEnabled(false);
    expect(await readiness(quote.id)).toMatchObject({ canSend: false, disabledReason: "Outbound email is disabled." });
    expect(await loadManualQuoteReceivedEmailUiState()).toEqual({
      outboundEmailEnabled: false,
      quoteManualReceivedTemplateConfigured: true,
    });
  });
});
