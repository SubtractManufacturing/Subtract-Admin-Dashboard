/** The Email page: what staff see of outbound mail, and who may let a message go to a customer. */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => void (process.env.POSTMARK_SERVER_TOKEN = "test-postmark-token"));

import "~/test/route-stage";
import { and, eq } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { PgBoss } from "pg-boss";

import { db } from "~/lib/db";
import { eventLogs, quotes, sentEmails } from "~/lib/db/schema";
import { QUEUES } from "~/lib/queue/types";
import * as emailPage from "~/routes/_protected.email._index";
import { staffDirectory } from "~/test/auth-staff";
import { emailEntities, ownEmailConfig, reloadEmail } from "~/test/email-fixtures";
import { mockServices } from "~/test/mocks/server";
import type { TestUser } from "~/test/mocks/users";
import { useQueue as testQueue } from "~/test/queue-harness";
import { backendPid, waitUntilBlocking } from "~/test/quotes-fixtures";
import { callAction, callLoader } from "~/test/route-harness";

const services = mockServices();
const staff = staffDirectory(services);
const config = ownEmailConfig();
const seed = emailEntities();
const queue = testQueue(QUEUES.SEND_EMAIL);
let user: TestUser;
let admin: TestUser;
let dev: TestUser;

beforeAll(async () => {
  user = await staff.add();
  admin = await staff.add({ role: "Admin" });
  dev = await staff.add({ role: "Dev" });
  // The approver columns point at these people; clear them before they go.
  return async () => {
    for (const { id } of [user, admin, dev]) {
      await db.update(sentEmails).set({ approvedByUserId: null }).where(eq(sentEmails.approvedByUserId, id));
      await db.update(sentEmails).set({ rejectedByUserId: null }).where(eq(sentEmails.rejectedByUserId, id));
    }
  };
});
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await queue.clear();
  await config.setSetting("outbound_approval_required", "true");
  await config.setSetting("outbound_approval_role_slugs", '["Admin"]');
});

const pending = (overrides = {}) => seed.email({ status: "pending_approval", ...overrides });
const act = (as: TestUser, form: Record<string, string>) =>
  callAction(emailPage.action, "/email", { headers: staff.as(as), form });
const review = (as: TestUser, id: number, decision: string) =>
  act(as, { intent: "reviewOutboundEmail", sentEmailId: String(id), decision });
const open = (as: TestUser, query = "") =>
  callLoader(emailPage.loader, `/email${query}`, { headers: staff.as(as) });
const jobs = () => queue.jobs<{ sentEmailId: number }>(QUEUES.SEND_EMAIL);

describe("approving", () => {
  it("queues exactly that message, once, after the configured delay", async () => {
    await config.setSetting("outbound_delay_minutes", "15");
    const email = await pending();
    expect(await (await review(admin, email.id, "approve")).json()).toEqual({ success: true, result: "approved" });
    expect(await reloadEmail(email.id)).toMatchObject({ status: "queued", approvedByUserId: admin.id });

    const again = await review(admin, email.id, "approve");
    expect(again.status).toBe(409);
    expect((await review(admin, email.id, "reject")).status).toBe(409);

    const queued = await jobs();
    expect(queued.map(({ data }) => data)).toEqual([{ sentEmailId: email.id }]);
    const delay = (queued[0].startAfter.getTime() - queued[0].createdOn.getTime()) / 60_000;
    expect(delay).toBeCloseTo(15, 0);
  });

  it("sends one message when two approvers click together", async () => {
    await config.setSetting("outbound_approval_role_slugs", '["Admin","Dev"]');
    const email = await pending();
    const answers = await Promise.all([review(admin, email.id, "approve"), review(dev, email.id, "approve")]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await jobs()).toHaveLength(1);
  });

  it.each([["approve", "rejected"], ["reject", "queued"]] as const)(
    "loses cleanly when a colleague decides first: %s after %s",
    async (decision, theirs) => {
      const email = await pending();
      let answer!: ReturnType<typeof review>;
      await db.transaction(async (tx) => {
        await tx.update(sentEmails).set({ status: theirs }).where(eq(sentEmails.id, email.id));
        // Still reads as waiting here, so the answer gets as far as its own update and blocks on ours.
        answer = review(admin, email.id, decision);
        await waitUntilBlocking(await backendPid(tx));
      });
      const response = await answer;
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(/not awaiting approval/);
      expect(await reloadEmail(email.id)).toMatchObject({ status: theirs, approvedByUserId: null, rejectedByUserId: null });
      expect(await jobs()).toHaveLength(0);
    },
  );

  it("is limited to the approver roles, whatever other rights someone has", async () => {
    const email = await pending();
    for (const person of [user, dev]) {
      for (const response of [
        await review(person, email.id, "approve"),
        await review(person, email.id, "reject"),
        await act(person, { intent: "emailPreviewToSelf", sentEmailId: String(email.id) }),
      ]) expect(response.status).toBe(403);
    }
    expect((await reloadEmail(email.id)).status).toBe("pending_approval");
    expect(await jobs()).toHaveLength(0);
    expect(services.calls("postmark")).toHaveLength(0);
  });

  it("is possible for role User when the settings say so", async () => {
    await config.setSetting("outbound_approval_role_slugs", '["User"]');
    const email = await pending();
    expect((await review(user, email.id, "approve")).status).toBe(200);
  });

  it("is closed while outbound email is switched off", async () => {
    const email = await pending();
    await config.setOutboundEnabled(false);
    expect((await review(admin, email.id, "approve")).status).toBe(403);
    expect((await open(admin)).status).toBe(403);
    expect((await reloadEmail(email.id)).status).toBe("pending_approval");
  });

  it("tells the approver when the queue refuses the message, and keeps it waiting for approval", async () => {
    const email = await pending();
    vi.spyOn(PgBoss.prototype, "send").mockRejectedValue(new Error("queue down"));
    const response = await review(admin, email.id, "approve");
    expect(await jobs()).toHaveLength(0);
    expect(response.status).toBe(503);
    expect(await reloadEmail(email.id)).toMatchObject({ status: "pending_approval", approvedByUserId: null });
    vi.restoreAllMocks();
    expect((await review(admin, email.id, "approve")).status).toBe(200);
    expect(await jobs()).toHaveLength(1);
  });

  it.each([
    ["no message", { intent: "reviewOutboundEmail", decision: "approve" }, 400, "Missing or invalid sent email id."],
    ["an unknown message", { intent: "reviewOutboundEmail", decision: "approve", sentEmailId: "2147483000" }, 404, "Email not found."],
    ["no decision", { intent: "reviewOutboundEmail", sentEmailId: "2147483000" }, 400, "Invalid decision."],
    ["an unknown action", { intent: "resend", decision: "approve", sentEmailId: "2147483000" }, 400, "Invalid action."],
  ])("refuses %s", async (_name, form, status, error) => {
    const response = await act(admin, form as Record<string, string>);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });
});

describe("rejecting", () => {
  it("sends nothing and puts the quote back where it was before", async () => {
    const quote = await seed.quote({ status: "Sent", validUntil: new Date("2030-01-01") });
    const email = await pending({ entityType: "quote", entityId: quote.entityId, quoteId: quote.id, contextKey: "quote_send" });
    await db.insert(eventLogs).values({
      entityType: "quote", entityId: quote.entityId, eventType: "quote_email_awaiting_approval", eventCategory: "communication",
      title: "Waiting", metadata: { sentEmailId: email.id, previousStatus: "RFQ" },
    });

    expect(await (await review(admin, email.id, "reject")).json()).toEqual({ success: true, result: "rejected" });
    expect(await reloadEmail(email.id)).toMatchObject({ status: "rejected", rejectedByUserId: admin.id, approvedByUserId: null });
    const [after] = await db.select().from(quotes).where(eq(quotes.id, quote.id));
    expect(after).toMatchObject({ status: "RFQ", validUntil: null });
    const [change] = await db.select().from(eventLogs)
      .where(and(eq(eventLogs.entityId, quote.entityId), eq(eventLogs.eventType, "quote_status_changed")));
    expect(change).toMatchObject({ userId: admin.id, userEmail: admin.email });
    expect(await jobs()).toHaveLength(0);
  });

  it("leaves a quote that was sent separately as it is when its acknowledgment is rejected", async () => {
    const quote = await seed.quote({ status: "Sent" });
    const email = await pending({ entityType: "quote", entityId: quote.entityId, quoteId: quote.id, contextKey: "quote_auto_created" });
    await review(admin, email.id, "reject");
    expect((await db.select().from(quotes).where(eq(quotes.id, quote.id)))[0].status).toBe("Sent");
  });

  it("does not reopen a quote the customer already accepted", async () => {
    const quote = await seed.quote({ status: "Accepted" });
    const email = await pending({ entityType: "quote", entityId: quote.entityId, quoteId: quote.id, contextKey: "quote_send" });
    await review(admin, email.id, "reject");
    expect((await db.select().from(quotes).where(eq(quotes.id, quote.id)))[0].status).toBe("Accepted");
  });
});

describe("previewing to your own inbox", () => {
  const preview = (id: number) => act(admin, { intent: "emailPreviewToSelf", sentEmailId: String(id) });

  it("goes to the approver only, marked as not sent, and leaves the message waiting", async () => {
    const email = await pending({ ccAddresses: ["cc@acme.example"], recipientOverride: "sandbox@subtract.example" });
    expect(await (await preview(email.id)).json()).toEqual({ success: true, result: "previewEmailed" });
    const [sent] = services.calls("postmark", "send");
    expect(sent.body).toMatchObject({ To: admin.email, Subject: "[Not sent to customer] Your order", HtmlBody: "<p>Thanks</p>" });
    expect(JSON.stringify(sent.body)).not.toContain("acme.example");
    expect((await reloadEmail(email.id)).status).toBe("pending_approval");
  });

  it("refuses a message that is not waiting", async () => {
    expect((await preview((await pending({ status: "sent" })).id)).status).toBe(409);
    expect((await preview(2147483000)).status).toBe(404);
    expect(services.calls("postmark")).toHaveLength(0);
  });

  it("says so when Postmark is down, without its internal message", async () => {
    services.use(http.post("https://api.postmarkapp.com/email", () => HttpResponse.json({ Message: "token xyz invalid" }, { status: 401 })));
    const response = await preview((await pending()).id);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("xyz");
  });
});

describe("the list", () => {
  it("shows waiting messages with who submitted them, and buttons to approvers only", async () => {
    const email = await pending({ sentByUserId: user.id, sentByUserEmail: user.email });
    const forAdmin = await (await open(admin)).json();
    const listed = forAdmin.pendingApprovalEmails.find(({ id }: { id: number }) => id === email.id);
    expect(listed).toMatchObject({ status: "pending_approval", submittedByLabel: expect.any(String) });
    expect(forAdmin.isApprover).toBe(true);
    expect((await (await open(user)).json()).isApprover).toBe(false);
    await db.update(sentEmails).set({ sentByUserId: null }).where(eq(sentEmails.id, email.id));
  });

  it("leaves out messages older than the configured age", async () => {
    const old = await seed.email({ status: "sent", createdAt: new Date(Date.now() - 50 * 3_600_000) });
    const fresh = await seed.email({ status: "sent" });
    const shown = async () => ((await (await open(admin)).json()).emails as Array<{ id: number }>).map(({ id }) => id);
    expect(await shown()).toEqual(expect.arrayContaining([old.id, fresh.id]));
    await config.setSetting("email_list_max_age_hours", "48");
    expect(await shown()).toContain(fresh.id);
    expect(await shown()).not.toContain(old.id);
  });

  it("pages 25 at a time and clamps a page that does not exist", async () => {
    for (let i = 0; i < 26; i += 1) await seed.email({ status: "sent" });
    const first = await (await open(admin, "?page=-3")).json();
    expect(first).toMatchObject({ emailListPage: 1 });
    expect(first.emails).toHaveLength(25);
    const last = await (await open(admin, "?page=9999")).json();
    expect(last.emailListPage).toBe(last.emailListTotalPages);
    expect(last.emails.length).toBeGreaterThan(0);
    const ids = new Set(first.emails.map(({ id }: { id: number }) => id));
    expect(last.emails.some(({ id }: { id: number }) => ids.has(id))).toBe(false);
  });
});
