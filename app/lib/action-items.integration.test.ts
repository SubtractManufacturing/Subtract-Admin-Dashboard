/** Requires DATABASE_URL with migrations applied. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  getActionItemCounts,
  getActionItemsForUser,
  markActionItemRead,
  resolveActionItem,
  retryActionItemNow,
  softDeleteActionItem,
} from "./action-items.server";
import { db } from "./db";
import { actionItems, users } from "./db/schema";
import { getEnv } from "./env.server";
import { inArray } from "drizzle-orm";

describe("Action Items command and query seam", () => {
  const userA = randomUUID();
  const userB = randomUUID();
  const itemIds: string[] = [];

  beforeAll(async () => {
    if (!getEnv("DATABASE_URL")) {
      throw new Error("DATABASE_URL or DATABASE_URL_FILE is required");
    }
    await db.insert(users).values([
      { id: userA, email: `${userA}@example.invalid`, role: "User" },
      { id: userB, email: `${userB}@example.invalid`, role: "Admin" },
    ]);
  });

  afterAll(async () => {
    if (itemIds.length) await db.delete(actionItems).where(inArray(actionItems.id, itemIds));
    await db.delete(users).where(inArray(users.id, [userA, userB]));
  });

  it("isolates explicit read state per user and removes resolved items from active counts", async () => {
    const [item] = await db
      .insert(actionItems)
      .values({
        type: "rfq_import_failure",
        title: "RFQ failed",
        description: "Storage unavailable",
        entityType: "rfq_import",
        entityId: `TEST-${randomUUID()}`,
      })
      .returning();
    itemIds.push(item.id);

    expect((await getActionItemCounts(userA)).unreadActive).toBeGreaterThanOrEqual(1);
    expect((await getActionItemCounts(userB)).unreadActive).toBeGreaterThanOrEqual(1);
    await markActionItemRead(item.id, { userId: userA, role: "User" });
    expect((await getActionItemsForUser(userA)).find((row) => row.id === item.id)?.isUnread).toBe(false);
    expect((await getActionItemsForUser(userB)).find((row) => row.id === item.id)?.isUnread).toBe(true);

    await softDeleteActionItem(item.id, { userId: userB, role: "Admin" });
    expect((await getActionItemsForUser(userA)).some((row) => row.id === item.id)).toBe(false);
  });

  it("only lets Admin or Dev resolve a Customer match review, and never deletes an active one", async () => {
    const [item] = await db
      .insert(actionItems)
      .values({
        type: "customer_match_review",
        title: "Review Customer",
        description: "Ambiguous email",
        entityType: "quote",
        entityId: "124",
      })
      .returning();
    itemIds.push(item.id);

    await expect(
      resolveActionItem(item.id, { userId: userA, role: "User" }, "Looks fine"),
    ).rejects.toThrow(/Admin or Dev/i);
    await expect(
      softDeleteActionItem(item.id, { userId: userB, role: "Admin" }),
    ).rejects.toThrow(/cannot be deleted/i);
    expect((await getActionItemsForUser(userA)).some((row) => row.id === item.id)).toBe(true);

    await resolveActionItem(item.id, { userId: userB, role: "Admin" });
    expect((await getActionItemsForUser(userA)).some((row) => row.id === item.id)).toBe(false);
  });

  it("prevents manual failure resolution and restricts team-wide soft deletion", async () => {
    const [item] = await db
      .insert(actionItems)
      .values({
        type: "rfq_import_failure",
        title: "RFQ failed",
        description: "Storage unavailable",
        entityType: "rfq_import",
        entityId: `TEST-${randomUUID()}`,
      })
      .returning();
    itemIds.push(item.id);

    await expect(
      resolveActionItem(item.id, { userId: userA, role: "User" }),
    ).rejects.toThrow(/resolve automatically/i);
    await expect(
      softDeleteActionItem(item.id, { userId: userA, role: "User" }),
    ).rejects.toThrow(/Admin or Dev/i);
    await softDeleteActionItem(item.id, { userId: userB, role: "Admin" });
    expect((await getActionItemsForUser(userB)).some((row) => row.id === item.id)).toBe(false);
  });

  async function seedItem(overrides: Partial<typeof actionItems.$inferInsert> = {}) {
    const [item] = await db
      .insert(actionItems)
      .values({
        type: "rfq_import_failure",
        title: "RFQ failed",
        description: "Storage unavailable",
        entityType: "rfq_import",
        entityId: `TEST-${randomUUID()}`,
        ...overrides,
      })
      .returning();
    itemIds.push(item.id);
    return item;
  }
  const user = { userId: userA, role: "User" as const };
  const admin = { userId: userB, role: "Admin" as const };

  it("counts an item as unread until this person opens it, however often they do", async () => {
    const item = await seedItem();
    const before = await getActionItemCounts(userA);
    await markActionItemRead(item.id, user);
    const row = await markActionItemRead(item.id, user);
    expect(row?.seenBy).toEqual([userA]);
    const after = await getActionItemCounts(userA);
    // Other tests may add items meanwhile; read items are the ones that are active but not unread.
    expect(after.totalActive - after.unreadActive).toBe(before.totalActive - before.unreadActive + 1);
    expect(await markActionItemRead(randomUUID(), user)).toBeNull();
  });

  it("drops a match review by itself once its candidates are no longer active", async () => {
    const item = await seedItem({
      type: "customer_match_review",
      entityType: "quote",
      entityId: "125",
      metadata: { candidateCustomerIds: [randomUUID(), randomUUID()] },
    });
    expect((await getActionItemsForUser(userA)).some((row) => row.id === item.id)).toBe(false);
  });

  it("records who resolved an item and with what decision, once", async () => {
    const item = await seedItem({ type: "customer_match_review", entityType: "quote", entityId: "126" });
    const resolved = await resolveActionItem(item.id, admin);
    expect(resolved).toMatchObject({ status: "resolved", resolvedBy: userB, resolution: "Not duplicates" });
    expect(resolved.resolvedAt).toBeInstanceOf(Date);
    await expect(resolveActionItem(item.id, admin, "Again")).rejects.toMatchObject({ status: 409 });
    await expect(resolveActionItem(randomUUID(), admin)).rejects.toMatchObject({ status: 404 });
  });

  it("lets a resolved match review be deleted, and answers null for one that is already gone", async () => {
    const item = await seedItem({ type: "customer_match_review", entityType: "quote", entityId: "127" });
    await resolveActionItem(item.id, admin);
    expect(await softDeleteActionItem(item.id, admin)).toMatchObject({ isArchived: true, deletedBy: userB });
    expect(await softDeleteActionItem(item.id, admin)).toBeNull();
    expect(await markActionItemRead(item.id, user)).toBeNull();
  });

  it("refuses Retry for ordinary users, other kinds of item, and imports nobody knows", async () => {
    const failure = await seedItem();
    const review = await seedItem({ type: "customer_match_review", entityType: "quote", entityId: "128" });
    await expect(retryActionItemNow(failure.id, user)).rejects.toMatchObject({ status: 403 });
    await expect(retryActionItemNow(review.id, admin)).rejects.toMatchObject({ status: 404 });
    await expect(retryActionItemNow(failure.id, admin)).rejects.toMatchObject({
      status: 404,
      message: "RFQ import ledger entry not found",
    });
  });
});
