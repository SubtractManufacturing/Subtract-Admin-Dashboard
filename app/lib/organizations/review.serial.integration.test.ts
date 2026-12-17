import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createCutoverFixture } from "~/test/cutover-fixtures";
import { db } from "../db";
import { customers, cutoverState, eventLogs, vendors } from "../db/schema";
import { clearReview, loadReviewRows, saveReview } from "./review.server";
import { recordShadowStage } from "./stage.server";

const fixture = createCutoverFixture("review-lock");
const { actor } = fixture;
beforeAll(async () => {
  await recordShadowStage();
  await fixture.seedUser();
});
afterAll(async () => fixture.cleanup());

function events(type: string, id: number) {
  return db
    .select()
    .from(eventLogs)
    .where(
      and(eq(eventLogs.entityType, type), eq(eventLogs.entityId, String(id))),
    );
}

it("serializes competing edits and rejects the stale reviewer", async () => {
  const seen = await fixture.seedCustomer();
  const { id } = seen;
  const attempts: ReturnType<typeof saveReview>[] = [];
  let results!: Promise<
    PromiseSettledResult<Awaited<ReturnType<typeof saveReview>>>[]
  >;
  await db.transaction(async (blocker) => {
    await blocker
      .select()
      .from(customers)
      .where(eq(customers.id, id))
      .for("update");
    for (const displayName of ["First", "Second"]) {
      attempts.push(
        saveReview(
          { type: "customer", id, seen, changes: { displayName } },
          actor,
        ),
      );
    }
    results = Promise.allSettled(attempts);
    // The second waiter can queue behind the first instead of directly behind us.
    await vi.waitFor(
      async () => {
        await blocker.execute(sql`select pg_stat_clear_snapshot()`);
        const [row] = await blocker.execute<{ count: number }>(sql`
        with recursive blocked(pid) as (
          select pg_backend_pid()
          union
          select a.pid from pg_stat_activity a join blocked b on b.pid = any(pg_blocking_pids(a.pid))
        ) select count(*)::int as count from blocked where pid <> pg_backend_pid()`);
        expect(row.count).toBe(2);
      },
      { timeout: 3000 },
    );
  });
  const settled = await results;
  const winners = settled.filter((r) => r.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect(settled.find((r) => r.status === "rejected")?.reason).toMatchObject({
    name: "ReviewError",
    status: 409,
  });
  expect(await events("customer", id)).toHaveLength(1);
  expect(
    (await loadReviewRows()).find((r) => r.type === "customer" && r.id === id),
  ).toMatchObject({
    displayName: winners[0].value.row.displayName,
    reviewed: true,
  });
});

it.each([{ maintenanceGate: true }, { stage: "switch" as const }])(
  "blocks both actions under %o",
  async (state) => {
    const seen = await fixture.seedVendor();
    const input = { type: "vendor" as const, id: seen.id, seen };
    await saveReview({ ...input, changes: {} }, actor);
    const revision = (await loadReviewRows()).find(
      (r) => r.type === "vendor" && r.id === seen.id,
    )!.revision;
    await db.update(cutoverState).set(state).where(eq(cutoverState.id, 1));
    try {
      const actions = await Promise.allSettled([
        saveReview({ ...input, changes: { displayName: "Blocked" } }, actor),
        clearReview("vendor", seen.id, revision),
      ]);
      for (const result of actions)
        expect(result).toMatchObject({
          status: "rejected",
          reason: { name: "ReviewError", status: 409 },
        });
      expect(
        (await loadReviewRows()).find(
          (r) => r.type === "vendor" && r.id === seen.id,
        ),
      ).toMatchObject({ displayName: seen.displayName, reviewed: true });
      expect(await events("vendor", seen.id)).toHaveLength(0);
    } finally {
      await db
        .update(cutoverState)
        .set({ stage: "shadow", maintenanceGate: false })
        .where(eq(cutoverState.id, 1));
    }
  },
);

it.each(["customer", "vendor"] as const)(
  "rolls back the %s and its event if marking fails",
  async (type) => {
    const seen =
      type === "customer"
        ? await fixture.seedCustomer()
        : await fixture.seedVendor();
    const table = type === "customer" ? customers : vendors;
    // Force the last statement to fail only for this fixture in the serial test database.
    const constraint = sql.identifier("reject_review_" + seen.id);
    await db.execute(sql`alter table cutover_review_marks add constraint ${constraint}
    check (legacy_id <> ${sql.raw(String(seen.id))}) not valid`);
    try {
      await expect(
        saveReview(
          { type, id: seen.id, seen, changes: { displayName: "Rollback" } },
          actor,
        ),
      ).rejects.toThrow();
      const [row] = await db.select().from(table).where(eq(table.id, seen.id));
      expect(row).toEqual(seen);
      expect(await events(type, seen.id)).toHaveLength(0);
    } finally {
      await db.execute(
        sql`alter table cutover_review_marks drop constraint ${constraint}`,
      );
    }
  },
);

it("rejects an undo from before a newer approval of identical names", async () => {
  const seen = await fixture.seedCustomer();
  const input = { type: "customer" as const, id: seen.id, seen, changes: {} };
  await saveReview(input, actor);
  const revision = (await loadReviewRows()).find(
    (r) => r.type === "customer" && r.id === seen.id,
  )!.revision;
  await saveReview(input, actor);
  await expect(
    clearReview("customer", seen.id, revision),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await loadReviewRows()).find(
      (r) => r.type === "customer" && r.id === seen.id,
    )?.reviewed,
  ).toBe(true);
});
