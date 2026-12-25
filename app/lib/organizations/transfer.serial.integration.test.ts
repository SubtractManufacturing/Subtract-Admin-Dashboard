import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createCutoverFixture } from "~/test/cutover-fixtures";
import { db } from "../db";
import { clearEnvCache } from "../env.server";
import {
  customers,
  cutoverReviewMarks,
  cutoverState,
  eventLogs,
  plannedMerges,
} from "../db/schema";
import { recordShadowStage } from "./stage.server";
import { clearReview, loadReviewRows, saveLocked, saveReview } from "./review.server";
import { loadGroups, saveGroup } from "./groups.server";
import { decrypt, encrypt, fingerprint, names, settings } from "./transfer-format.server";
import { convertLegacy } from "./transfer-legacy.server";
import { parties, partyHash } from "./transfer-rows.server";
import { exportReviews, transfer } from "./transfer.server";

const qa = createCutoverFixture("export"),
  dest = createCutoverFixture("import");
beforeAll(async () => {
  for (const key of ["CUTOVER_PRODUCTION_TARGET", "CUTOVER_REHEARSAL_TARGET", "CUTOVER_LOCAL_ID"]) {
    vi.stubEnv(key, undefined);
    vi.stubEnv(key + "_FILE", undefined);
  }
  vi.stubEnv("CUTOVER_LOCAL_ID", "local-0123456789abcdef");
  await recordShadowStage();
  await qa.seedUser();
  await dest.seedUser();
  vi.stubEnv("CUTOVER_TRANSFER_KEY_FILE", undefined);
  vi.stubEnv("CUTOVER_TRANSFER_KEY", "ab".repeat(32));
  clearEnvCache();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  clearEnvCache();
  for (const f of [qa, dest])
    await db.delete(plannedMerges).where(eq(plannedMerges.createdBy, f.userId));
  await dest.cleanup();
  await qa.cleanup();
});
// The first test counts what the destination user did, so start from nothing.
beforeEach(async () => {
  await db.delete(cutoverReviewMarks).where(eq(cutoverReviewMarks.reviewedBy, dest.userId));
  await db.delete(eventLogs).where(eq(eventLogs.userId, dest.userId));
});
it("transfers corrections and a mixed-role contact plan atomically, with replay and conflict checks", async () => {
  const c = await qa.seedCustomer({
    displayName: "Initial",
    email: "person@example.invalid",
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  });
  const v = await qa.seedVendor({
    displayName: "Example",
    email: "other@example.invalid",
  });
  const key = "customer:" + c.id,
    other = "vendor:" + v.id;
  await saveReview(
    {
      type: "customer",
      id: c.id,
      seen: c,
      changes: { displayName: "Example" },
    },
    qa.actor,
  );
  await saveReview(
    { type: "vendor", id: v.id, seen: v, changes: {} },
    qa.actor,
  );
  const members = (await loadGroups()).rows
    .filter((r) => [key, other].includes(r.key))
    .map(({ key, fingerprint }) => ({ key, fingerprint }));
  const group = {
    members,
    plan: null,
    survivor: key,
    sources: {},
    note: "Both roles",
    intent: "approve",
    contacts: { into: { [other]: key }, fields: { [key]: { email: other } } },
  };
  await saveGroup(group, qa.userId);
  const here = settings().here;
  vi.stubEnv("CUTOVER_TRANSFER_KEY", undefined);
  clearEnvCache();
  await expect(exportReviews(here)).rejects.toThrow("CUTOVER_TRANSFER_KEY");
  await saveReview(
    { type: "vendor", id: v.id, seen: v, changes: {} },
    qa.actor,
  );
  vi.stubEnv("CUTOVER_TRANSFER_KEY", "ab".repeat(32));
  clearEnvCache();
  const file = await exportReviews(here);
  const b = decrypt(file);
  expect(b.groups.find((g) => g.survivor === key)).toMatchObject({
    status: "Approved",
    note: group.note,
    contacts: group.contacts,
  });
  // Return fixture to its original state, simulating the pristine destination.
  await db.delete(plannedMerges).where(eq(plannedMerges.createdBy, qa.userId));
  await db
    .delete(cutoverReviewMarks)
    .where(eq(cutoverReviewMarks.reviewedBy, qa.userId));
  await db.delete(eventLogs).where(eq(eventLogs.userId, qa.userId));
  await db
    .update(customers)
    .set({ displayName: c.displayName, updatedAt: c.updatedAt })
    .where(eq(customers.id, c.id));
  const preview = () => transfer(file, dest.actor);
  const apply = (token: string) =>
    transfer(file, dest.actor, { token, destination: here });
  const initial = await preview();
  expect(initial.counts).toMatchObject({
    correct: 1,
    approve: 1,
    "approve group": 1,
  });
  const late = await qa.seedCustomer();
  await expect(apply(initial.token)).rejects.toThrow("preview changed");
  expect((await preview()).arrivals.map((r) => r.key)).toContain(
    "customer:" + late.id,
  );
  await db
    .update(customers)
    .set({ isArchived: true })
    .where(eq(customers.id, c.id));
  expect((await preview()).counts).toMatchObject({
    archived: 1,
    "member conflict": 1,
  });
  await db
    .update(customers)
    .set({ isArchived: false, displayName: "Independent" })
    .where(eq(customers.id, c.id));
  expect((await preview()).counts.stale).toBe(1);
  await db
    .update(customers)
    .set({ displayName: c.displayName })
    .where(eq(customers.id, c.id));
  const before = await preview();
  await expect(
    transfer(file, dest.actor, { token: before.token, destination: "wrong" }),
  ).rejects.toThrow("preview changed");
  await expect(
    transfer(file, qa.actor, { token: before.token, destination: here }),
  ).rejects.toThrow("preview changed");
  const held = decrypt(file);
  const heldEntry = held.rows.find((r) => r.key === key)!;
  heldEntry.status = "hold";
  heldEntry.reason = "source hold";
  expect((await transfer(encrypt(held), dest.actor)).counts).toMatchObject({
    held: 1,
    "member conflict": 1,
  });
  const absent = decrypt(file);
  absent.rows.push({
    ...heldEntry,
    key: "vendor:2147483647",
    status: "review",
    reason: null,
  });
  expect((await transfer(encrypt(absent), dest.actor)).counts.missing).toBe(1);
  expect(
    await db.select().from(eventLogs).where(eq(eventLogs.userId, dest.userId)),
  ).toHaveLength(0);
  const constraint = sql.identifier("reject_transfer_" + c.id);
  await db.execute(
    sql`alter table event_logs add constraint ${constraint} check (event_type <> 'cutover_transfer') not valid`,
  );
  try {
    await expect(apply(before.token)).rejects.toThrow();
    expect((await preview()).eligible).toBe(3);
    expect(
      await db
        .select()
        .from(eventLogs)
        .where(eq(eventLogs.userId, dest.userId)),
    ).toHaveLength(0);
  } finally {
    await db.execute(sql`alter table event_logs drop constraint ${constraint}`);
  }
  expect((await apply(before.token)).applied).toBe(true);
  const replay = await preview();
  expect(replay.counts).toMatchObject({
    "already applied": 2,
    "already present": 1,
  });
  expect(replay.eligible).toBe(0);
  expect((await apply(replay.token)).applied).toBe(false);
  const [copied] = await db
    .select()
    .from(customers)
    .where(eq(customers.id, c.id));
  expect(copied).toMatchObject({ displayName: "Example", email: c.email });
  expect(
    await db
      .select()
      .from(cutoverReviewMarks)
      .where(eq(cutoverReviewMarks.reviewedBy, dest.userId)),
  ).toHaveLength(2);
  const saved = (await loadGroups()).plans.find((p) => p.survivor === key)!;
  expect(saved).toMatchObject({
    contacts: group.contacts,
    approvedBy: dest.actor.email,
    status: "Approved",
  });
  const refreshed = (await loadGroups()).rows
    .filter((r) => [key, other].includes(r.key))
    .map(({ key, fingerprint }) => ({ key, fingerprint }));
  await saveGroup(
    {
      ...group,
      members: refreshed,
      plan: { id: saved.id, revision: saved.revision },
      intent: "draft",
      note: "Other decision",
    },
    dest.userId,
  );
  expect((await preview()).counts["plan conflict"]).toBe(1);
  await db
    .update(cutoverState)
    .set({ maintenanceGate: true })
    .where(eq(cutoverState.id, 1));
  try {
    await expect(preview()).rejects.toThrow("maintenance");
    await expect(apply(before.token)).rejects.toThrow("maintenance");
    await expect(exportReviews(here)).rejects.toThrow("maintenance");
  } finally {
    await db
      .update(cutoverState)
      .set({ maintenanceGate: false })
      .where(eq(cutoverState.id, 1));
  }
  const draftFile = await exportReviews(here);
  const draft = decrypt(draftFile).groups.find((p) => p.survivor === key);
  expect(draft).toMatchObject({
    status: "Draft",
    approval: null,
    note: "Other decision",
  });
  await db
    .delete(plannedMerges)
    .where(eq(plannedMerges.createdBy, dest.userId));
  const draftPreview = await transfer(draftFile, dest.actor);
  expect(draftPreview.counts["save draft"]).toBe(1);
  await transfer(draftFile, dest.actor, {
    token: draftPreview.token,
    destination: here,
  });
  expect(
    (await loadGroups()).plans.find((p) => p.survivor === key),
  ).toMatchObject({
    status: "Draft",
    approvedAt: null,
    contacts: group.contacts,
  });
  await db
    .update(cutoverState)
    .set({ stage: "switch" })
    .where(eq(cutoverState.id, 1));
  try {
    await expect(preview()).rejects.toThrow("Shadow");
  } finally {
    await db
      .update(cutoverState)
      .set({ stage: "shadow" })
      .where(eq(cutoverState.id, 1));
  }
  await expect(
    transfer(encrypt({ ...b, target: "x".repeat(20) }), dest.actor),
  ).rejects.toThrow("Wrong destination");
});

it("orders corrections by the locked writes and exports the current row after Undo", async () => {
  const c = await qa.seedCustomer({ displayName: "First" });
  const input = { type: "customer" as const, id: c.id, seen: c };
  const here = settings().here;
  const entry = async () => decrypt(await exportReviews(here)).rows.find(r => r.key === "customer:" + c.id)!;
  const original = await entry();
  await db.transaction(async tx => {
    // This transaction starts first, but acquires the customer lock last.
    await tx.execute(sql`select now()`);
    await saveReview({ ...input, changes: { displayName: "Second" } }, qa.actor);
    await saveLocked(tx, {
      ...input, seen: { ...c, displayName: "Second" }, changes: { displayName: "Third" },
    }, qa.actor);
  });
  expect(await entry()).toMatchObject({ status: "review", expected: original.expected });
  const row = (await loadReviewRows()).find(r => r.type === "customer" && r.id === c.id)!;
  await clearReview("customer", c.id, row.revision);
  const current = await db.transaction(async tx => (await parties(tx, "customer", c.id))[0]);
  expect(await entry()).toMatchObject({ status: "unreviewed", expected: partyHash(current) });
});

it("excludes blank-to-null no-ops without blocking valid clears", async () => {
  const here = settings().here;
  const a = await qa.seedCustomer({ companyName: "  " });
  const b = await qa.seedCustomer({ companyName: "Clear me" });
  const bundle = decrypt(await exportReviews(here));
  bundle.groups = [];
  bundle.rows = bundle.rows.filter(r => [a.id, b.id].some(id => r.key === "customer:" + id));
  for (const r of bundle.rows) {
    r.final.companyName = null;
    r.result = fingerprint(r.final);
    r.status = "review";
    r.reason = null;
    r.mark = { by: qa.userId, at: bundle.exportedAt };
  }
  const file = encrypt(bundle);
  const preview = await transfer(file, dest.actor);
  expect(preview.counts).toMatchObject({ "invalid correction": 1, correct: 1 });
  await transfer(file, dest.actor, { token: preview.token, destination: here });
  const company = async (id: number) => (await db.select().from(customers).where(eq(customers.id, id)))[0].companyName;
  expect(await company(a.id)).toBe("  ");
  expect(await company(b.id)).toBeNull();
});

it("rehearses a full synthetic historical capture with corrections, unchanged marks and a held conflict", async () => {
  const fixture = createCutoverFixture("historic");
  const source = "z".repeat(20),
    target = "y".repeat(20),
    capturedUTC = "2026-03-01T00:00:00.000Z";
  const at = "2026-02-01 00:00:00",
    checksum = "f".repeat(64);
  const time = new Date("2026-01-01T00:00:00Z");
  vi.stubEnv("CUTOVER_PRODUCTION_TARGET", target);
  vi.stubEnv("CUTOVER_REHEARSAL_TARGET", settings().here);
  clearEnvCache();
  try {
    const keys = new Set<string>();
    for (let i = 0; i < 189; i++) {
      const data = {
        displayName: "Fixture " + i,
        createdAt: time,
        updatedAt: time,
      };
      keys.add(
        i < 171
          ? "customer:" + (await fixture.seedCustomer(data)).id
          : "vendor:" + (await fixture.seedVendor(data)).id,
      );
    }
    const original = await db.transaction(async (tx) => [
      ...(await parties(tx, "customer")),
      ...(await parties(tx, "vendor")),
    ]);
    const baseline = original
      .filter((p) => keys.has(p.key))
      .map((p) => ({
        kind: p.key.split(":")[0],
        id: Number(p.key.split(":")[1]),
        created: p.created,
        updated: p.updated,
        archived: false,
        fields: names.parse({
          displayName: p.displayName,
          companyName: p.companyName,
          contactName: p.contactName,
        }),
        other_hash: p.other,
      }));
    const rows = baseline.map((p, i) => {
      const fields =
        i < 114 ? { ...p.fields, displayName: "Corrected " + i } : p.fields;
      return {
        ...p,
        fields,
        result_fingerprint: fingerprint(fields),
        reviewed_by: "historical",
        reviewed_at: at,
        edits:
          i < 114
            ? [
                {
                  at,
                  by: "historical",
                  fields: { displayName: fields.displayName },
                },
              ]
            : [],
      };
    });
    const meta = { source, target, version: 1 };
    const records = rows.map((r, i) => ({
      kind: r.kind,
      id: r.id,
      status: i === 113 ? "hold" : i < 113 ? "edit" : "mark only",
      changes: i < 114 ? { displayName: r.fields.displayName } : {},
      resultFingerprint: r.result_fingerprint,
      reviewedBy: r.reviewed_by,
      reviewedAt: at,
      expected: baseline[i],
    }));
    const bundle = convertLegacy(
      { ...meta, baseline, rows, capturedUTC, backupUTC: at },
      { ...meta, records, report: { sha256: checksum, captured: capturedUTC } },
      checksum,
    );
    const file = encrypt(bundle);
    const first = await transfer(file, dest.actor);
    expect(first.mode).toBe("rehearsal");
    expect(first.counts).toMatchObject({ correct: 113, approve: 75, held: 1 });
    const result = await transfer(file, dest.actor, {
      token: first.token,
      destination: first.here,
    });
    expect(result.applied).toBe(true);
    expect((await transfer(file, dest.actor)).counts).toMatchObject({
      "already applied": 188,
      held: 1,
    });
    const [held] = await db
      .select()
      .from(customers)
      .where(eq(customers.id, baseline[113].id));
    expect(held.displayName).toBe(baseline[113].fields.displayName);
  } finally {
    await fixture.cleanup();
    vi.stubEnv("CUTOVER_PRODUCTION_TARGET", undefined);
    vi.stubEnv("CUTOVER_REHEARSAL_TARGET", undefined);
    clearEnvCache();
  }
}, 60000);
