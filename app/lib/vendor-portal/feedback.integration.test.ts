import "~/test/unlocked-stage";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import {
  createTestVendor,
  deleteTestOrganizations,
} from "~/test/seed-organizations";
import { db } from "~/lib/db";
import {
  eventLogs,
  orders,
  users,
  vendorJobFeedback as feedback,
} from "~/lib/db/schema";
import { action } from "~/routes/v.$accountId.jobs.$orderNumber_.feedback";
import { loadJobs } from "./jobs.server";
import { reserveJob } from "~/lib/job-board/reservations.server";
import { feedbackForOrder, feedbackForVendor } from "./feedback.server";

vi.mock("~/lib/auth.server", () => ({
  requireStaff: async (request: Request) => ({
    actor: {
      kind: "staff",
      userId: "staff-id",
      role: request.headers.get("role"),
    },
    userDetails: { name: "Alex", email: "alex@example.org" },
    headers: new Headers({ "Set-Cookie": "refresh=1" }),
  }),
}));

const prefix = crypto.randomUUID();
const due = new Date("2027-01-12T15:00:00Z");
const orgIds: string[] = [];
let a: string, b: string;
let orderIds: number[];

beforeAll(async () => {
  const shops = await Promise.all(
    ["A", "B"].map((name) => createTestVendor({ displayName: "Shop " + name })),
  );
  orgIds.push(...shops.map((shop) => shop.organizationId));
  [a, b] = shops.map((shop) => shop.id);
  const jobs = await db
    .insert(orders)
    .values(
      ["open", "assigned", "duplicate", "duplicate", "held"].map((suffix) => ({
        orderNumber: prefix + suffix,
        status: "Waiting_For_Shop_Selection" as const,
        vendorPay: "340.00",
        deliveryDate: due,
        leadTime: 8,
      })),
    )
    .returning();
  orderIds = jobs.map((job) => job.id);
  await db.insert(users).values({ id: prefix, email: `${prefix}@example.org` });
});

afterAll(async () => {
  await db.delete(feedback).where(inArray(feedback.orderId, orderIds));
  await db.delete(orders).where(inArray(orders.id, orderIds));
  await db.delete(eventLogs).where(eq(eventLogs.userId, prefix));
  await db.delete(users).where(eq(users.id, prefix));
  await deleteTestOrganizations(orgIds);
});

function send(
  accountId: string,
  fields: Record<string, string>,
  job = "open",
  role = "Dev",
  origin = "https://portal.test",
  method = "POST",
) {
  return action({
    request: new Request("http://portal.test/feedback", {
      method,
      headers: { role, origin },
      body: new URLSearchParams(fields),
    }),
    params: { accountId, orderNumber: prefix + job },
    context: {},
  });
}
const actor = (vendorAccountId: string) => ({
  kind: "vendor" as const,
  source: "staff" as const,
  userId: prefix,
  email: "staff@example.org",
  vendorAccountId,
});
async function board(accountId: string) {
  return (await loadJobs(actor(accountId), { view: "board" })).find(
    (job) => job.orderNumber === prefix + "open",
  )!;
}

it("requires Dev, POST and a matching host, and retains private refresh headers", async () => {
  for (const role of ["User", "Admin"])
    await expect(send(a, {}, "open", role)).rejects.toMatchObject({
      status: 404,
    });
  for (const origin of [
    "https://other.test",
    "https://portal.test:8080",
    "null",
  ]) {
    const response = await send(a, {}, "open", "Dev", origin);
    expect(response.status).toBe(403);
    expect(response.headers.get("Set-Cookie")).toBe("refresh=1");
  }
  expect(
    (await send(a, {}, "open", "Dev", "https://portal.test", "PUT")).status,
  ).toBe(405);
});
it("rejects empty feedback without inserting", async () => {
  expect((await send(a, {})).status).toBe(400);
  expect(await feedbackForOrder(orderIds[0])).toHaveLength(0);
});
it("rejects duplicate numbers and assignment to either shop without inserting", async () => {
  expect((await send(a, { comment: "test" }, "duplicate")).status).toBe(409);
  await db
    .update(orders)
    .set({ vendorAccountId: b })
    .where(eq(orders.id, orderIds[1]));
  for (const shop of [a, b]) {
    const result = await send(shop, { comment: "test" }, "assigned");
    expect(result.status).toBe(409);
    expect(result.headers.get("Cache-Control")).toContain("no-store");
    expect(await result.json()).toEqual({
      error: "This job is no longer open.",
    });
  }
  expect(await feedbackForOrder(orderIds[1])).toHaveLength(0);
  expect(await feedbackForOrder(orderIds[3])).toHaveLength(0);
  const current = await loadJobs(actor(b), {
    orderNumber: prefix + "assigned",
  });
  expect(current[0]).not.toHaveProperty("feedback");
});
it("snapshots live terms, isolates shops and preserves the last message through restore", async () => {
  expect((await board(a)).feedback).toBeNull();
  const result = await send(a, {
    reasons: "pay_too_low",
    comment: "Only A",
    targetPay: "$1,250.50",
    vendorPay: "999",
    submittedBy: "fake",
    source: "vendor",
    vendorAccountId: b,
    notInterested: "on",
  });
  expect(result.status).toBe(200);
  expect(result.headers.get("Set-Cookie")).toBe("refresh=1");
  expect((await board(b)).feedback).toBeNull();
  await send(b, { comment: "Only B" });
  await db
    .update(orders)
    .set({ vendorPay: "555", deliveryDate: null, leadTime: 10 })
    .where(eq(orders.id, orderIds[0]));
  const first = (
    await db.select().from(feedback).where(eq(feedback.vendorAccountId, a))
  )[0];
  expect(first).toMatchObject({
    vendorPay: "340.00",
    deliveryDate: due,
    leadTime: 8,
    submittedBy: "staff-id",
    source: "staff",
  });
  const hidden = (await board(a)).feedback;
  expect(hidden).toEqual({
    notInterested: true,
    last: {
      comment: "Only A",
      reasons: ["pay_too_low"],
      targetPay: "1250.50",
      targetLeadTime: null,
      createdAt: expect.any(String),
    },
  });
  expect((await board(b)).feedback).toMatchObject({
    notInterested: false,
    last: { comment: "Only B" },
  });
  expect((await send(a, {})).status).toBe(200);
  expect((await board(a)).feedback).toEqual({
    ...hidden,
    notInterested: false,
  });
  expect((await send(a, {})).status).toBe(400);
  const history = await feedbackForVendor(a);
  expect(history).toHaveLength(2);
  expect(history[0]).toMatchObject({
    reasons: [],
    wasHidden: true,
    notInterested: false,
    vendorPay: "555.00",
  });
  expect(
    (await feedbackForOrder(orderIds[0])).map((r) => r.vendorAccountId),
  ).toEqual([a, b, a]);
});
it("rejects feedback on a held job, including from the shop holding it", async () => {
  expect((await send(a, { notInterested: "on" }, "held")).status).toBe(200);
  expect(await reserveJob(actor(a), prefix + "held")).toBeTruthy();
  for (const shop of [a, b])
    expect((await send(shop, { comment: "test" }, "held")).status).toBe(409);
  expect(await feedbackForOrder(orderIds[4])).toHaveLength(1);
  const [held] = await loadJobs(actor(a), { orderNumber: prefix + "held" });
  expect(held).toMatchObject({ view: "current", reserved: true });
  expect(held).not.toHaveProperty("feedback");
});
