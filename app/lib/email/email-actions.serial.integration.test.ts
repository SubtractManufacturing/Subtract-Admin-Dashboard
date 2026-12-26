import "~/test/unlocked-stage";
/**
 * What staff can do from the send dialog and the approval page: preview, queue,
 * and mail themselves a copy. A copy must reach the staff member and never the
 * customer.
 */
import { randomUUID } from "node:crypto";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { sentEmailAttachments } from "~/lib/db/schema";
import { QUEUES } from "~/lib/queue/types";
import { uploadFile } from "~/lib/s3.server";
import { emailEntities, emailsFor, ownEmailConfig, reloadEmail, seedSender } from "~/test/email-fixtures";
import { mockServices } from "~/test/mocks/server";
import { useQueue as testQueue } from "~/test/queue-harness";
import { handleEmailPreviewAction, handleEmailQueueAction } from "./outbound-email-route-actions.server";
import { sendApprovalPreviewToApproverInbox } from "./send-approval-preview-to-self.server";
import { sendDraftTemplateTestEmail } from "./send-draft-template-test-email.server";

vi.hoisted(() => {
  process.env.POSTMARK_SERVER_TOKEN = "test-token";
});

const services = mockServices();
const config = ownEmailConfig();
const seed = emailEntities();
const queue = testQueue(QUEUES.SEND_EMAIL);
const sent = () => services.calls("postmark").map((call) => call.body as Record<string, unknown>);

function form(fields: Record<string, string | string[]>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    for (const item of [value].flat()) data.append(key, item);
  }
  return data;
}

beforeEach(async () => {
  await queue.clear();
});

describe("the send dialog", () => {
  async function dialog(fields: Record<string, string | string[]> = {}) {
    await config.createTemplate("quote_send", {
      layoutSlug: "styled-quote",
      subjectTemplate: "Quote {{quoteNumber}}",
      bodyCopy: { intro: "Hi {{customerName}}", cta: { buttonLabel: "", link: "" }, wrapUp: "", footerNotice: "" },
    });
    const quote = await seed.quote();
    const formData = form({
      contextKey: "quote_send",
      entityType: "quote",
      entityId: quote.entityId,
      subject: "Quote {{quoteNumber}}",
      idempotencyKey: randomUUID(),
      ...fields,
    });
    const expected = { contextKey: "quote_send", entityType: "quote", entityId: quote.entityId } as const;
    const auth = await seedSender();
    return {
      quote,
      preview: () => handleEmailPreviewAction({ auth, formData, expected }),
      send: () => handleEmailQueueAction({ auth, formData, expected }),
    };
  }

  it("previews exactly what will be sent, with this send's edits, and stores nothing", async () => {
    const { quote, preview, send } = await dialog({ "slot.intro": "Dear {{customerName}}, as discussed" });
    const body = (await (await preview()).json()) as { html: string };
    expect(body).toMatchObject({ subject: `Quote ${quote.quoteNumber}`, to: quote.customerEmail });
    expect(body.html).toContain("Dear Acme Robotics, as discussed");
    expect(await emailsFor("quote", quote.id)).toEqual([]);

    const response = await send();
    expect(await response.json()).toEqual({ success: true, delivery: "queued" });
    const [row] = await emailsFor("quote", quote.id);
    expect({ html: row.htmlBody, subject: row.subject, to: row.toAddresses[0] }).toEqual(body);
  });

  it("refuses to preview or send for a quote other than the one on the page", async () => {
    const other = await seed.quote();
    const { quote, preview, send } = await dialog({ entityId: other.entityId });
    for (const response of [await preview(), await send()]) expect(response.status).toBe(400);
    expect([...(await emailsFor("quote", quote.id)), ...(await emailsFor("quote", other.id))]).toEqual([]);
  });

  it.each([
    ["no context", { contextKey: "" }, "Invalid or missing contextKey"],
    ["an unknown context", { contextKey: "nope" }, "Invalid or missing contextKey"],
    ["another context than the page's", { contextKey: "quote_manual_created" }, "Invalid email context for this route"],
    ["no entity", { entityId: "" }, "Missing entityId"],
    ["an unknown entity type", { entityType: "vendor" }, "Invalid or missing entityType"],
    ["another entity type than the page's", { entityType: "order" }, "Invalid email entity type for this route"],
  ])("rejects a form with %s", async (_case, fields, error) => {
    const { quote, send } = await dialog(fields);
    const response = await send();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(await emailsFor("quote", quote.id)).toEqual([]);
  });

  it("passes on why a send or a preview was refused", async () => {
    const { send, preview } = await dialog({ subject: "{{purchaseOrder}}", idempotencyKey: "" });
    expect((await send()).status).toBe(400);
    const refused = await preview();
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: expect.stringContaining("{{purchaseOrder}}") });
  });

  it("is closed while outbound email is switched off", async () => {
    const { quote, preview, send } = await dialog();
    await config.setOutboundEnabled(false);
    for (const response of [await preview(), await send()]) expect(response.status).toBe(403);
    expect(await emailsFor("quote", quote.id)).toEqual([]);
  });

  it("answers 429 to a second click on Send", async () => {
    const { send } = await dialog();
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
  });
});

describe("an approver mailing the waiting message to themselves", () => {
  it("gets the message with its files; the customer, cc and override get nothing", async () => {
    await config.setSetting("outbound_global_bcc", "archive@subtract.example");
    const email = await seed.email({
      status: "pending_approval",
      ccAddresses: ["boss@acme.example"],
      recipientOverride: "qa@subtract.example",
    });
    const file = await seed.file({ fileName: "Q-1.pdf" });
    await uploadFile({ key: file.s3Key, buffer: Buffer.from("pdf"), contentType: "application/pdf", fileName: "Q-1.pdf" });
    await db.insert(sentEmailAttachments).values({ sentEmailId: email.id, attachmentId: file.id });

    await sendApprovalPreviewToApproverInbox(email, "approver@staff.example");
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({
      To: "approver@staff.example",
      Subject: "[Not sent to customer] Your order",
      HtmlBody: "<p>Thanks</p>",
      Attachments: [{ Name: "Q-1.pdf", Content: Buffer.from("pdf").toString("base64") }],
    });
    expect(sent()[0]).not.toHaveProperty("Cc");
    expect(sent()[0]).not.toHaveProperty("Bcc");
    expect((await reloadEmail(email.id)).status).toBe("pending_approval");
  });

  it("is refused while outbound email is switched off", async () => {
    await config.setOutboundEnabled(false);
    await expect(sendApprovalPreviewToApproverInbox(await seed.email(), "approver@staff.example")).rejects.toMatchObject({
      message: expect.stringMatching(/disabled/),
      permanent: true,
    });
    expect(sent()).toHaveLength(0);
  });
});

describe("test-sending a template draft", () => {
  async function send(fields: Record<string, string>, recipientEmail = "me@staff.example") {
    return sendDraftTemplateTestEmail({
      formData: form({ layoutSlug: "branded-markdown", subjectTemplate: "Hi {{customerName}}", "slot.body": "Body", ...fields }),
      recipientEmail,
      identity: await config.createIdentity(),
      actorSource: { email: "me@staff.example", name: "Morgan" },
    });
  }

  it("fills in samples, snippets and the sender's name, and ignores the recipient override", async () => {
    await config.setSetting("recipient_override", "qa@subtract.example");
    await config.setSnippet("default_signature", "The Subtract team");
    await expect(
      send({
        subjectTemplate: "Quote {{quoteNumber}} for {{somethingNew}}",
        "slot.body": "From {{userName}}, {{default_signature}}, about {{partNames}}",
      }),
    ).resolves.toEqual({ ok: true });
    expect(sent()[0]).toMatchObject({
      To: "me@staff.example",
      Subject: "[Template preview] Quote [quoteNumber] for [somethingNew]",
    });
    expect(sent()[0].HtmlBody).toContain("From Morgan, The Subtract team, about [partNames]");
  });

  it("uses a realistic quote for the quote layout", async () => {
    await send({
      layoutSlug: "styled-quote",
      subjectTemplate: "Quote {{quoteNumber}}",
      "slot.intro": "Total {{total}}",
      "slot.cta.buttonLabel": "Pay",
      "slot.cta.link": "{{paymentLinkUrl}}",
    });
    expect(sent()[0].Subject).toBe("[Template preview] Quote Q-0001-SAMPLE");
    expect(sent()[0].HtmlBody).toContain("Total $1,234.56");
    expect(sent()[0].HtmlBody).toContain('href="https://example.com/sample-payment"');
  });

  it("sends the simple layout as plain text without markup", async () => {
    await send({ layoutSlug: "simple-markdown", "slot.body": "Line one\n\n<script>x()</script>Tom & Co" });
    expect(sent()[0].HtmlBody).toContain("Tom &amp; Co");
    expect(sent()[0].HtmlBody).not.toContain("<script");
  });

  it.each([
    ["an account without an address", {}, "", /no valid email address/],
    ["an empty subject", { subjectTemplate: " " }, undefined, /Subject is required/],
    ["an unknown layout", { layoutSlug: "fancy" }, undefined, /Invalid layout slug/],
    [
      "a javascript link",
      { layoutSlug: "styled-quote", "slot.cta.buttonLabel": "Go", "slot.cta.link": "javascript:alert(1)" },
      undefined,
      /must start with http/,
    ],
    [
      "a link that becomes unsafe after merging",
      { layoutSlug: "styled-quote", "slot.cta.buttonLabel": "Go", "slot.cta.link": "{{unknownLink}}" },
      undefined,
      /must start with http/,
    ],
  ])("refuses %s", async (_case, fields, recipient, message) => {
    await expect(send(fields as Record<string, string>, recipient)).resolves.toMatchObject({
      ok: false,
      status: 400,
      error: expect.stringMatching(message),
    });
    expect(sent()).toHaveLength(0);
  });

  it("reports a Postmark failure to the person who clicked", async () => {
    services.use(http.post("https://api.postmarkapp.com/email", () => HttpResponse.json({ Message: "bad sender" }, { status: 422 })));
    await expect(send({})).resolves.toMatchObject({ ok: false, status: 502, error: expect.stringContaining("bad sender") });
  });
});
