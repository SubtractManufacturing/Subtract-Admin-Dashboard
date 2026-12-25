import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";

import { db } from "./db";
import { eventLogs } from "./db/schema";
import {
  createBatchEvents,
  createEvent,
  deleteOldEvents,
  dismissEvent,
  getEventById,
  getEventsByEntity,
  getEventsForOrder,
  getEventStats,
  getRecentEvents,
  restoreEvent,
  type EventLogInput,
} from "./events";
import { createOrdersFixture } from "~/test/orders-fixture";

const fixture = createOrdersFixture("evt");
const ids: string[] = [];
afterAll(async () => {
  if (ids.length) await db.delete(eventLogs).where(inArray(eventLogs.id, ids));
  await fixture.cleanup();
});

/** `entityType` is unique per test, so counts are exact on a shared database. */
async function log(input: Partial<EventLogInput> & { entityType: string }, createdAt?: string) {
  const event = await createEvent({
    entityId: "1",
    eventType: "test_event",
    eventCategory: "system",
    title: "Test",
    ...input,
  });
  ids.push(event.id);
  if (createdAt) {
    await db.update(eventLogs).set({ createdAt: new Date(createdAt) }).where(eq(eventLogs.id, event.id));
  }
  return event;
}

describe("the timeline of one record", () => {
  it("shows its newest events first, up to the limit, without dismissed ones", async () => {
    const entityType = fixture.next();
    const old = await log({ entityType, title: "old" }, "2026-01-01T00:00:00Z");
    const mid = await log({ entityType, title: "mid" }, "2026-01-02T00:00:00Z");
    const recent = await log({ entityType, title: "new" }, "2026-01-03T00:00:00Z");
    await log({ entityType, entityId: "2", title: "someone else's" });
    const titles = async (limit?: number) => (await getEventsByEntity(entityType, "1", limit)).map((e) => e.title);

    expect(await titles()).toEqual(["new", "mid", "old"]);
    expect(await titles(2)).toEqual(["new", "mid"]);
    await dismissEvent(mid.id, "ops@staff.example");
    expect(await titles()).toEqual(["new", "old"]);
    await restoreEvent(mid.id);
    expect(await titles()).toEqual(["new", "mid", "old"]);
    expect([old.entityId, recent.entityId]).toEqual(["1", "1"]);
  });

  it("includes changes to the order's parts, but not the same part changed on another order", async () => {
    const [order, other] = [await fixture.order(), await fixture.order()];
    const part = await fixture.part();
    const base = { entityType: "part", entityId: part.id };
    await log({ entityType: "order", entityId: String(order.id), title: "order" }, "2026-01-01T00:00:00Z");
    await log({ ...base, title: "string id", metadata: { orderId: String(order.id) } }, "2026-01-02T00:00:00Z");
    await log({ ...base, title: "number id", metadata: { orderId: order.id } }, "2026-01-03T00:00:00Z");
    await log({ ...base, title: "other order", metadata: { orderId: other.id } });
    await log({ ...base, title: "no order" });
    expect((await getEventsForOrder(order.id)).map((e) => e.title)).toEqual(["number id", "string id", "order"]);
    expect(await getEventsForOrder(order.id, 1)).toHaveLength(1);
  });
});

describe("dismissing and restoring", () => {
  it("records who dismissed it, and clears that on restore", async () => {
    const event = await log({ entityType: fixture.next() });
    expect(await dismissEvent(event.id, "ops@staff.example")).toMatchObject({
      isDismissed: true,
      dismissedBy: "ops@staff.example",
      dismissedAt: expect.any(Date),
    });
    expect(await restoreEvent(event.id)).toMatchObject({ isDismissed: false, dismissedBy: null, dismissedAt: null });
    expect(await dismissEvent(randomUUID(), "x")).toBeNull();
    expect(await restoreEvent(randomUUID())).toBeNull();
  });

  it("hides an excluded entity from reading, dismissing, restoring and lists", async () => {
    const entityType = fixture.next();
    const secret = await log({ entityType, entityId: "secret" });
    const visible = await log({ entityType, entityId: "open" });
    const exclude = { entityType, entityId: "secret" };
    expect(await getEventById(secret.id, exclude)).toBeNull();
    expect(await dismissEvent(secret.id, "x", exclude)).toBeNull();
    expect(await restoreEvent(secret.id, exclude)).toBeNull();
    expect((await getEventById(secret.id))?.isDismissed).toBe(false);
    expect((await getEventById(visible.id, exclude))?.id).toBe(visible.id);
    const list = await getRecentEvents({ entityType, excludeEntity: exclude });
    expect([list.totalCount, list.events.map((e) => e.entityId)]).toEqual([1, ["open"]]);
  });
});

describe("the event list filters", () => {
  it("combine, page and count the whole result", async () => {
    const entityType = fixture.next();
    const days = ["01", "02", "03", "04"];
    for (const day of days) {
      await log(
        { entityType, title: `Day ${day}`, eventCategory: day === "04" ? "financial" : "system" },
        `2026-02-${day}T12:00:00Z`,
      );
    }
    const titles = async (filters: Parameters<typeof getRecentEvents>[0]) => {
      const { events, totalCount } = await getRecentEvents({ entityType, ...filters });
      return [events.map((e) => e.title.slice(-2)).join(), totalCount];
    };
    expect(await titles({})).toEqual(["04,03,02,01", 4]);
    expect(await titles({ sortOrder: "asc" })).toEqual(["01,02,03,04", 4]);
    expect(await titles({ limit: 2, offset: 1 })).toEqual(["03,02", 4]);
    expect(await titles({ eventCategory: "financial" })).toEqual(["04", 1]);
    expect(
      await titles({ startDate: new Date("2026-02-02T12:00:00Z"), endDate: new Date("2026-02-03T12:00:00Z") }),
    ).toEqual(["03,02", 2]);
    expect(await titles({ entityId: "2" })).toEqual(["", 0]);
  });

  it("search title, description and record id", async () => {
    const entityType = fixture.next();
    await log({ entityType, title: "Invoice paid" });
    await log({ entityType, description: "for Invoice 7" });
    await log({ entityType, entityId: "Invoice-9" });
    await log({ entityType, title: "Shipped" });
    expect((await getRecentEvents({ entityType, searchTerm: "Invoice" })).totalCount).toBe(3);
  });

  it("can list dismissed events only", async () => {
    const entityType = fixture.next();
    const gone = await log({ entityType });
    await log({ entityType });
    await dismissEvent(gone.id, "x");
    expect((await getRecentEvents({ entityType, dismissedOnly: true })).events.map((e) => e.id)).toEqual([gone.id]);
  });
});

describe("writing events", () => {
  it("rolls back with the change it describes", async () => {
    const entityType = fixture.next();
    await expect(
      db.transaction(async (tx) => {
        await createEvent({ entityType, entityId: "1", eventType: "t", eventCategory: "system", title: "t" }, tx);
        throw new Error("the change failed");
      }),
    ).rejects.toThrow("the change failed");
    expect(await getEventsByEntity(entityType, "1")).toEqual([]);
  });

  it("counts by category", async () => {
    const entityType = fixture.next();
    const base = { entityType, entityId: "1", eventType: "t", title: "t" } as const;
    const created = await createBatchEvents([
      { ...base, eventCategory: "system" },
      { ...base, eventCategory: "system" },
      { ...base, eventCategory: "financial" },
    ]);
    ids.push(...created.map((e) => e.id));
    expect(await getEventStats(entityType)).toEqual({ totalEvents: 3, eventsByCategory: { system: 2, financial: 1 } });
    expect(await createBatchEvents([])).toEqual([]);
  });

  it.fails("BUG: the old-event cleanup always reports 0 deleted", async () => {
    // A 30-year cutoff, so no other test file's events are old enough to go.
    const event = await log({ entityType: fixture.next() }, "1990-01-01T00:00:00Z");
    const deleted = await deleteOldEvents(365 * 30);
    const [left] = await db.select({ n: sql<number>`count(*)::int` }).from(eventLogs).where(eq(eventLogs.id, event.id));
    expect(left.n).toBe(0);
    expect(deleted).toBe(1);
  });
});
