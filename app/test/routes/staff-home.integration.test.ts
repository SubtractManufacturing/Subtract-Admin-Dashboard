/** What every staff member lands on: the dashboard and Action Items. */
import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "~/lib/db";
import { actionItems } from "~/lib/db/schema";
import * as dashboard from "~/routes/_protected._index";
import * as items from "~/routes/_protected.ActionItems";
import * as layout from "~/routes/_protected+/_layout";
import { staffDirectory } from "~/test/auth-staff";
import { mockServices } from "~/test/mocks/server";
import type { TestUser } from "~/test/mocks/users";
import { callAction, callLoader } from "~/test/route-harness";
import { routeRecords } from "~/test/route-records";

const services = mockServices();
const staff = staffDirectory(services);
const records = routeRecords();
const itemIds: string[] = [];
let user: TestUser;
let admin: TestUser;

beforeAll(async () => {
  user = await staff.add();
  admin = await staff.add({ role: "Admin" });
});
afterAll(async () => {
  if (itemIds.length) await db.delete(actionItems).where(inArray(actionItems.id, itemIds));
  await records.cleanup();
});

describe("Action Items", () => {
  async function addItem(type: "rfq_import_failure" | "customer_match_review") {
    const [row] = await db
      .insert(actionItems)
      .values({ type, title: "Check this", description: "", entityType: "test", entityId: randomUUID() })
      .returning();
    itemIds.push(row.id);
    return row;
  }
  const act = (as: TestUser, intent: string, id: string) =>
    callAction(items.action, "/ActionItems", { headers: staff.as(as), form: { intent, actionItemId: id } });
  const stored = async (id: string) => (await db.select().from(actionItems).where(eq(actionItems.id, id)))[0];
  const listed = async (as: TestUser, id: string) => {
    const response = await callLoader(items.loader, "/ActionItems", { headers: staff.as(as) });
    return ((await response.json()).items as Array<{ id: string; isUnread: boolean }>).find((item) => item.id === id);
  };

  it("marks an item read for the reader only, and updates the badge", async () => {
    const item = await addItem("rfq_import_failure");
    expect(await listed(user, item.id)).toMatchObject({ isUnread: true });
    expect((await act(user, "read", item.id)).headers.get("Location")).toBe("/ActionItems");
    expect(await listed(user, item.id)).toMatchObject({ isUnread: false });
    expect(await listed(admin, item.id)).toMatchObject({ isUnread: true });
  });

  it.each([
    ["resolve", "customer_match_review"],
    ["retry", "rfq_import_failure"],
    ["delete", "rfq_import_failure"],
  ] as const)("does not let role User %s a %s", async (intent, type) => {
    const item = await addItem(type);
    const response = await act(user, intent, item.id);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Admin or Dev role required" });
    expect(await stored(item.id)).toMatchObject({ status: "active", isArchived: false });
  });

  it("lets Admin decide a match review once, under their own name", async () => {
    const item = await addItem("customer_match_review");
    expect((await act(admin, "delete", item.id)).status).toBe(409);
    expect((await act(admin, "resolve", item.id)).status).toBe(302);
    expect(await stored(item.id)).toMatchObject({ status: "resolved", resolvedBy: admin.id, resolution: "Not duplicates" });
    expect((await act(admin, "resolve", item.id)).status).toBe(409);
    expect(await listed(user, item.id)).toBeUndefined();
  });

  it("lets Admin delete a failed import notice", async () => {
    const item = await addItem("rfq_import_failure");
    expect((await act(admin, "delete", item.id)).status).toBe(302);
    expect(await stored(item.id)).toMatchObject({ isArchived: true, deletedBy: admin.id });
  });

  it("explains a missing item, an unknown one and an unknown action", async () => {
    expect((await act(admin, "read", "")).status).toBe(400);
    expect((await act(admin, "resolve", randomUUID())).status).toBe(404);
    expect((await act(admin, "archive", randomUUID())).status).toBe(400);
  });
});

describe("the dashboard", () => {
  const open = async (query: string) =>
    (await (await callLoader(dashboard.loader, `/${query}`, { headers: staff.as(user) })).json()) as {
      orders: Array<{ order_number: string; customer_name: string; po_amount: string }>;
      quotes: Array<{ quote_number: string }>;
      stats: { openPOs: number };
    };

  beforeAll(async () => {
    const { id } = await records.customer({ name: "Dashboard Widgets" });
    for (let i = 0; i < 11; i += 1) {
      await records.order(id, { totalPrice: "12.50" });
      await records.quote(id);
    }
  });

  it("shows 10 rows unless 25 or 50 are asked for", async () => {
    for (const query of ["", "?ordersLimit=100000&quotesLimit=-1", "?ordersLimit=abc&quotesLimit=11"]) {
      const { orders, quotes } = await open(query);
      expect([orders.length, quotes.length], query).toEqual([10, 10]);
    }
    const { orders, quotes, stats } = await open("?ordersLimit=25&quotesLimit=50");
    expect(orders.length).toBeGreaterThan(10);
    expect(quotes.length).toBeGreaterThan(10);
    expect(stats.openPOs).toBeGreaterThanOrEqual(11);
  });

  it("limits rows to the chosen period, without archived orders", async () => {
    const { id } = await records.customer();
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
    // Tomorrow's date keeps them ahead of rows other tests add meanwhile.
    const recent = await records.order(id, { createdAt: daysAgo(-1) });
    const archived = await records.order(id, { createdAt: daysAgo(-1), status: "Archived" });
    const old = await records.order(id, { createdAt: daysAgo(400) });
    const numbers = async (query: string) => (await open(query)).orders.map((order) => order.order_number);

    const week = await numbers("?period=7&ordersLimit=50");
    expect(week).toContain(recent.orderNumber);
    expect(week).not.toContain(old.orderNumber);
    expect(week).not.toContain(archived.orderNumber);
  });
});

describe("the app shell", () => {
  const shell = async (as: TestUser) =>
    (await callLoader(layout.loader, "/", { headers: staff.as(as) })).json();

  it("offers the part admin tools to Admin only", async () => {
    expect(await shell(admin)).toMatchObject({ canUsePartAssetAdmin: true, userDetails: { role: "Admin" } });
    expect(await shell(user)).toMatchObject({ canUsePartAssetAdmin: false, showAdminConsole: false });
  });

  it("signs out from the sidebar", async () => {
    const response = await callAction(layout.action, "/", { headers: staff.as(user) });
    expect(response.headers.get("Location")).toBe("/login");
    expect(response.headers.get("Set-Cookie")).toMatch(/sb-supabase-auth-token=;.*Max-Age=0/);
    expect(services.calls("supabase", "logout")).toHaveLength(1);
  });
});
