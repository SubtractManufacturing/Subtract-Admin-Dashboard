import "~/test/unlocked-stage";
/** The outbound email list. A window in the far future keeps other tests' rows out. */
import { gte } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { emailEntities, seedSender } from "~/test/email-fixtures";
import {
  countSentEmailsInListWindow,
  getSentEmailStatusCounts,
  hasBlockingOrderContextSend,
  listPendingApprovalEmails,
  listRecentSentEmails,
} from "./sent-emails.server";
import { db } from "./db";
import { sentEmails } from "./db/schema";

const seed = emailEntities();
const at = (minute: number) => new Date(Date.UTC(2091, 3, 1, 12, minute));
beforeEach(() => db.delete(sentEmails).where(gte(sentEmails.createdAt, at(0))));

describe("the outbound email list", () => {
  it("shows newest first, page by page, with order numbers and the names of the people involved", async () => {
    const named = await seedSender("Sam Sender");
    const nameless = await seedSender("  ");
    const order = await seed.order();
    const base = { sentByUserId: named.user.id };
    const older = await seed.email({ ...base, createdAt: at(1), entityId: order.entityId });
    const quoteMail = await seed.email({
      createdAt: at(2),
      entityType: "quote",
      entityId: order.entityId,
      status: "sent",
      approvedByUserId: nameless.user.id,
    });
    const orphan = await seed.email({ ...base, createdAt: at(3), entityId: "2000000000", rejectedByUserId: named.user.id });

    const all = await listRecentSentEmails({ minCreatedAt: at(1) });
    expect(all.map((row) => row.id)).toEqual([orphan.id, quoteMail.id, older.id]);
    expect(all[2]).toMatchObject({ orderNumber: order.orderNumber, submittedByLabel: "Sam Sender", approvedByLabel: null });
    // A quote can share its number with an order; it must not borrow the order's link.
    expect(all[1]).toMatchObject({ orderNumber: null, submittedByLabel: null, approvedByLabel: nameless.user.email });
    expect(all[0]).toMatchObject({ orderNumber: null, rejectedByLabel: "Sam Sender" });

    const second = await listRecentSentEmails({ minCreatedAt: at(1), limit: 1, offset: 1 });
    expect(second.map((row) => row.id)).toEqual([quoteMail.id]);
    expect((await listRecentSentEmails({ minCreatedAt: at(2) })).map((row) => row.id)).toEqual([orphan.id, quoteMail.id]);
    expect(await countSentEmailsInListWindow(at(2))).toBe(2);
    expect(await countSentEmailsInListWindow(null)).toBeGreaterThanOrEqual(3);
  });

  it("counts every status once and puts the oldest waiting message first", async () => {
    const window = new Date(Date.UTC(2092, 0, 1));
    const when = (minute: number) => new Date(window.getTime() + minute * 60_000);
    const statuses = ["queued", "sending", "sending", "sent", "failed", "bounced", "bounced", "rejected"] as const;
    for (const status of statuses) await seed.email({ status, createdAt: when(0) });
    const late = await seed.email({ status: "pending_approval", createdAt: when(9) });
    const early = await seed.email({ status: "pending_approval", createdAt: when(1) });

    expect(await getSentEmailStatusCounts(window)).toEqual({
      inFlight: 3,
      pendingApproval: 2,
      sent: 1,
      failed: 1,
      bounced: 2,
      rejected: 1,
      total: 10,
    });
    expect((await listPendingApprovalEmails(window)).map((row) => row.id)).toEqual([early.id, late.id]);
    expect((await listPendingApprovalEmails()).map((row) => row.id)).toEqual(expect.arrayContaining([early.id, late.id]));
  });

  it("blocks a second confirmation only for the same order and the same kind of email", async () => {
    const order = await seed.order();
    const other = await seed.order();
    await seed.email({ entityId: order.entityId, status: "sent" });
    await seed.email({ entityId: other.entityId, entityType: "quote", status: "sent" });
    expect(await hasBlockingOrderContextSend(order.entityId, "order_confirmation")).toBe(true);
    expect(await hasBlockingOrderContextSend(order.entityId, "quote_send")).toBe(false);
    expect(await hasBlockingOrderContextSend(other.entityId, "order_confirmation")).toBe(false);
  });
});
