import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";

import { db } from "./db";
import { quotes } from "./db/schema";
import { archiveNote, createNote, getNotes, updateNote, validateEntityExists } from "./notes";
import { addOrderNote, deleteOrderNote, getOrderNotes, getOrderNotesWithUsers, updateOrderNote } from "./order-notes";
import { createOrdersFixture } from "~/test/orders-fixture";

const fixture = createOrdersFixture("note");
afterAll(() => fixture.cleanup());

describe("notes on a record", () => {
  it("shows live notes newest first with their author", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T10:00:00Z") });
    try {
      const order = await fixture.order();
      const user = await fixture.user({ name: "Ada" });
      const entity = { entityType: "order", entityId: String(order.id) };
      const add = (content: string, createdBy: string, createdAt: string) =>
        createNote({ ...entity, content, createdBy, createdAt: new Date(createdAt) } as Parameters<typeof createNote>[0]);
      await add("first", user.id, "2026-01-01T00:00:00Z");
      const second = await add("second", "SYSTEM", "2026-01-02T00:00:00Z");
      await add("third", "deleted-user", "2026-01-03T00:00:00Z");

      expect((await getNotes("order", String(order.id))).map((n) => [n.content, n.authorName, n.authorEmail])).toEqual([
        ["third", null, null],
        ["second", "System", null],
        ["first", "Ada", user.email],
      ]);
      await archiveNote(second.id);
      expect((await getNotes("order", String(order.id))).map((n) => n.content)).toEqual(["third", "first"]);
      expect(await getNotes("order", "2000000000")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs adding, editing and archiving, with only the start of a long note", async () => {
    const order = await fixture.order();
    const actor = { userEmail: "ops@staff.example" };
    const note = await createNote(
      { entityType: "order", entityId: String(order.id), content: "x".repeat(150), createdBy: "system" },
      actor,
    );
    const edited = await updateNote(note.id, "short", actor);
    expect(edited.content).toBe("short");
    await archiveNote(note.id, actor);
    const events = await fixture.events("order", order.id);
    expect(events.map((e) => e.eventType)).toEqual(["note_added", "note_updated", "note_archived"]);
    expect(events[0]).toMatchObject({
      userEmail: "ops@staff.example",
      metadata: { noteId: note.id, content: "x".repeat(100) },
    });
  });

  it.each([
    ["updating", (id: string) => updateNote(id, "x")],
    ["archiving", (id: string) => archiveNote(id)],
  ])("%s a note that is gone fails", async (_name, run) => {
    await expect(run(randomUUID())).rejects.toThrow();
  });
});

describe("validateEntityExists", () => {
  it("accepts a note target only when the record exists and is of that type", async () => {
    const order = await fixture.order();
    const part = await fixture.part();
    const customer = await fixture.customer();
    const vendor = await fixture.vendor();
    const [quote] = await db
      .insert(quotes)
      .values({ quoteNumber: fixture.next(), customerAccountId: customer.id })
      .returning({ id: quotes.id });
    try {
      const cases: Array<[string, string, boolean]> = [
        ["order", String(order.id), true],
        ["quote", String(quote.id), true],
        ["part", part.id, true],
        ["customer", customer.id, true],
        ["vendor", vendor.id, true],
        ["order", "2000000000", false],
        ["quote", "2000000000", false],
        ["part", randomUUID(), false],
        ["part", "not-a-uuid", false],
        ["customer", vendor.id, false],
        ["vendor", customer.id, false],
        ["customer", "12", false],
        ["order", "abc", false],
        ["user", "1", false],
      ];
      for (const [type, id, expected] of cases) {
        expect(await validateEntityExists(type, id), `${type} ${id}`).toBe(expected);
      }
    } finally {
      await db.delete(quotes).where(eq(quotes.id, quote.id));
    }
  });
});

describe("notes stored on the order row (legacy)", () => {
  const stored = async (id: number) => ({ notes: (await fixture.readOrder(id)).notes ?? undefined });

  it("adds, edits and removes, newest first", async () => {
    const order = await fixture.order();
    const user = await fixture.user({ name: "Ada" });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T10:00:00Z") });
    try {
      await addOrderNote(order.id, user.id, "one");
      vi.setSystemTime(new Date("2026-03-01T10:00:01Z"));
      await addOrderNote(order.id, "someone-else-1234", "two");
    } finally {
      vi.useRealTimers();
    }
    const [two, one] = await getOrderNotes(await stored(order.id));
    expect([two.note, one.note]).toEqual(["two", "one"]);
    await updateOrderNote(order.id, one.id, "one, edited");
    expect(await getOrderNotesWithUsers(await stored(order.id))).toMatchObject([
      { note: "two", userName: null, userEmail: "User someone-..." },
      { note: "one, edited", userName: "Ada", userEmail: user.email },
    ]);
    await deleteOrderNote(order.id, two.id);
    expect((await getOrderNotes(await stored(order.id))).map((n) => n.note)).toEqual(["one, edited"]);
  });

  it("refuses to edit a note that is not there", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const order = await fixture.order();
    await expect(updateOrderNote(order.id, "1", "x")).rejects.toThrow("No notes found");
    await expect(deleteOrderNote(order.id, "1")).rejects.toThrow("No notes found");
    await addOrderNote(order.id, "u", "one");
    await expect(updateOrderNote(order.id, "nope", "x")).rejects.toThrow("Note not found");
    expect(await getOrderNotes({})).toEqual([]);
    expect(await getOrderNotes({ notes: "plain text" })).toEqual([]);
    expect(await getOrderNotesWithUsers({ notes: "plain text" })).toEqual([]);
    vi.restoreAllMocks();
  });
});
