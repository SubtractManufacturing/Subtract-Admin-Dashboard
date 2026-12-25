/** The Events page: audit trail for staff, with the cutover kept to Admin and Dev. */
import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { eventLogs, orders, quotes, type EventLog } from "~/lib/db/schema";
import { CUTOVER_EVENT_ENTITY } from "~/lib/organizations/stage.server";
import * as events from "~/routes/_protected.events._index";
import { staffDirectory } from "~/test/auth-staff";
import { mockServices } from "~/test/mocks/server";
import { SESSION_COOKIE, SUPABASE_TEST_URL, supabaseSession, type TestUser } from "~/test/mocks/users";
import { callAction, callLoader } from "~/test/route-harness";
import { routeRecords } from "~/test/route-records";

const services = mockServices();
const staff = staffDirectory(services);
const records = routeRecords();
const marker = `events-page-${randomUUID()}`;
const eventIds: string[] = [];
let user: TestUser;
let admin: TestUser;

async function addEvent(values: Partial<typeof eventLogs.$inferInsert> = {}) {
  const [row] = await db
    .insert(eventLogs)
    .values({ entityType: "part", entityId: marker, eventType: "test", eventCategory: "system", title: marker, ...values })
    .returning();
  eventIds.push(row.id);
  return row;
}
const stored = async (id: string) => (await db.select().from(eventLogs).where(eq(eventLogs.id, id)))[0];
const act = (as: TestUser, form: Record<string, string>) =>
  callAction(events.action, "/events", { headers: staff.as(as), form });
const list = async (as: TestUser, query = "") => {
  const response = await callLoader(events.loader, `/events?search=${marker}${query}`, { headers: staff.as(as) });
  return (await response.json()) as { events: EventLog[]; totalCount: number };
};

beforeAll(async () => {
  user = await staff.add();
  admin = await staff.add({ role: "Admin" });
});
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterAll(async () => {
  await db.delete(eventLogs).where(inArray(eventLogs.id, eventIds));
  await records.cleanup();
});

describe("cutover events", () => {
  let cutover: EventLog;
  beforeAll(async () => {
    cutover = await addEvent({ ...CUTOVER_EVENT_ENTITY });
  });

  it("are listed and opened for Admin", async () => {
    expect((await list(admin)).events.map(({ id }) => id)).toContain(cutover.id);
    const response = await act(admin, { intent: "viewDetails", eventId: cutover.id });
    expect((await response.json()).event.id).toBe(cutover.id);
  });

  it("are invisible to role User in the list, by id, and to dismiss or restore", async () => {
    expect((await list(user)).events.map(({ id }) => id)).not.toContain(cutover.id);
    expect(await (await act(user, { intent: "viewDetails", eventId: cutover.id })).json()).toEqual({ event: null });
    expect((await act(user, { intent: "dismiss", eventId: cutover.id })).status).toBe(404);
    expect((await act(user, { intent: "restore", eventId: cutover.id })).status).toBe(404);
    expect((await stored(cutover.id)).isDismissed).toBe(false);
  });

  it("cannot be forged by hand, even by Admin", async () => {
    const response = await act(admin, {
      intent: "manualEvent", ...CUTOVER_EVENT_ENTITY, eventType: "cutover_stage_changed", eventCategory: "system", title: marker,
    });
    expect(response.status).toBe(403);
  });
});

describe("the list", () => {
  it("filters by category, date and dismissal, and pages", async () => {
    const old = await addEvent({ eventCategory: "financial", createdAt: new Date("2020-02-01T12:00:00Z") });
    const older = await addEvent({ eventCategory: "financial", createdAt: new Date("2020-01-01T12:00:00Z") });
    const dismissed = await addEvent({ eventCategory: "quality", isDismissed: true });

    const ids = async (query: string) => (await list(user, query)).events.map(({ id }) => id);
    expect(await ids("&category=financial")).toEqual([old.id, older.id]);
    expect(await ids("&category=financial&sort=asc")).toEqual([older.id, old.id]);
    expect(await ids("&category=financial&startDate=2020-01-15&endDate=2020-02-15")).toEqual([old.id]);
    expect(await ids("&category=dismissed")).toEqual([dismissed.id]);
    expect(await list(user, "&category=financial&limit=1&offset=1")).toMatchObject({
      events: [{ id: older.id }],
      totalCount: 2,
    });
  });

  it.each(["&category=nonsense", "&startDate=nonsense"])("shows nothing instead of crashing for %s", async (query) => {
    expect(await list(user, query)).toMatchObject({ events: [], totalCount: 0 });
  });
});

describe("dismissing and restoring", () => {
  it("records who dismissed the event", async () => {
    const event = await addEvent();
    expect(await (await act(user, { intent: "dismiss", eventId: event.id })).json()).toEqual({ success: true });
    expect(await stored(event.id)).toMatchObject({ isDismissed: true, dismissedBy: user.email });
    await act(user, { intent: "restore", eventId: event.id });
    expect(await stored(event.id)).toMatchObject({ isDismissed: false, dismissedBy: null });
  });

  it("brings an archived order and quote back and says who did it", async () => {
    const { id: accountId } = await records.customer();
    const order = await records.order(accountId, { status: "Archived" });
    const quote = await records.quote(accountId, { isArchived: true, archivedAt: new Date() });

    await act(user, { intent: "restoreOrder", orderId: String(order.id) });
    await act(user, { intent: "restoreQuote", quoteId: String(quote.id) });

    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0].status).toBe("Pending");
    expect((await db.select().from(quotes).where(eq(quotes.id, quote.id)))[0]).toMatchObject({ isArchived: false, archivedAt: null });
    for (const [entityId, eventType] of [[order.id, "order_restored"], [quote.id, "quote_restored"]] as const) {
      const rows = await db.select().from(eventLogs).where(eq(eventLogs.entityId, String(entityId)));
      expect(rows).toContainEqual(expect.objectContaining({ eventType, userId: user.id, userEmail: user.email }));
    }
  });

  it.each([
    ["dismiss", 400], ["restore", 400], ["restoreOrder", 400], ["restoreQuote", 400], ["", 400],
  ])("refuses %j without a record", async (intent, status) => {
    expect((await act(user, { intent })).status).toBe(status);
  });

  it("reports a failure when the order does not exist", async () => {
    expect((await act(user, { intent: "restoreOrder", orderId: "2147483000" })).status).toBe(500);
  });

  it.fails("BUG: restoring a quote that does not exist is reported as done", async () => {
    const response = await act(user, { intent: "restoreQuote", quoteId: "2147483000" });
    expect(await response.json()).not.toMatchObject({ success: true });
  });
});

describe("events written by hand", () => {
  const manual = {
    intent: "manualEvent", entityType: "part", entityId: marker, eventType: "note", eventCategory: "quality", title: marker,
  };

  it("are stored and shown in the list", async () => {
    const { event } = await (await act(user, manual)).json();
    eventIds.push(event.id);
    expect((await list(user, "&category=quality")).events.map(({ id }) => id)).toContain(event.id);
  });

  it.fails("BUG: any staff member can write an audit event in a colleague's name", async () => {
    const response = await act(user, { ...manual, eventType: "user.role_changed", userEmail: admin.email });
    const { event } = await response.json();
    if (event) eventIds.push(event.id);
    expect(event?.userEmail).not.toBe(admin.email);
  });
});

it.fails("BUG: a session renewed while saving on the Events page is not sent back to the browser", async () => {
  // The renewed refresh token replaces the old one, so the browser is left with a used one.
  const session = { ...supabaseSession(user), expires_at: Math.floor(Date.now() / 1000) - 60, expires_in: 0 };
  const cookie = `${SESSION_COOKIE}=base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`;
  const renewed = vi.fn(() => HttpResponse.json(supabaseSession(user)));
  services.use(http.post(`${SUPABASE_TEST_URL}/auth/v1/token`, renewed));

  const page = await callLoader(events.loader, "/events", { headers: { Cookie: cookie } });
  // Named apart from the others: it stays dismissed.
  const event = await addEvent({ entityId: randomUUID(), title: "renewal" });
  const save = await callAction(events.action, "/events", {
    headers: { Cookie: cookie }, form: { intent: "dismiss", eventId: event.id },
  });
  // Guard: the page load does renew, and the action got through to its work.
  if (!page.headers.get("Set-Cookie")?.includes("base64-") || save.status !== 200 || renewed.mock.calls.length !== 2) return;
  expect(save.headers.get("Set-Cookie") ?? "").toContain("base64-");
});
