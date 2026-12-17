import { randomInt } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createCutoverFixture } from "~/test/cutover-fixtures";
import { db } from "../db";
import { getEnv } from "../env.server";
import {
  customers,
  customerEmailAliases,
  plannedMerges,
  plannedMergeMembers,
  cutoverState,
} from "../db/schema";
import { suggestGroups } from "./groups";
import { saveGroup, loadGroups } from "./groups.server";
import { recordShadowStage } from "./stage.server";

const fixture = createCutoverFixture("group");
const { userId } = fixture;
const id = randomInt(1000000000, 2000000000);
const buyer = "customer:" + id;
const vendor = "vendor:" + id;
let other: string;
let enteredShadow = false;
beforeAll(async () => {
  if (!getEnv("DATABASE_URL"))
    throw new Error("Set DATABASE_URL to a disposable database.");
  await recordShadowStage();
  enteredShadow = true;
  await fixture.seedUser();
  await fixture.seedCustomer(
    {
      id,
      displayName: "Lee",
      companyName: "Lake",
      paymentTerms: "Net 30",
      email: "lee@gmail.com",
      billingCity: "Portland",
    },
    ["office@lake.example"],
  );
  await fixture.seedVendor({
    id,
    displayName: "Mo",
    companyName: "Lake LLC",
    paymentTerms: "Net 60",
    email: "mo@lake.example",
    shippingCity: "Seattle",
  });
  other =
    "customer:" +
    (
      await fixture.seedCustomer({
        displayName: "Pat",
        email: "pat@gmail.com",
        paymentTerms: "Net 15",
      })
    ).id;
});
afterAll(async () => {
  if (!enteredShadow) return;
  await db.delete(plannedMerges).where(eq(plannedMerges.createdBy, userId));
  await db
    .update(cutoverState)
    .set({ stage: "shadow" })
    .where(eq(cutoverState.id, 1));
  await fixture.cleanup();
});
async function request() {
  const { rows } = await loadGroups();
  const members = rows
    .filter((r) => [buyer, other, vendor].includes(r.key))
    .map(({ key, fingerprint }) => ({ key, fingerprint }));
  return {
    intent: "approve",
    plan: null,
    survivor: buyer,
    members,
    note: "Lake",
    sources: {
      name: vendor,
      kind: buyer,
      primary: other,
      shipping: vendor,
      customerTerms: other,
      customerBilling: buyer,
    },
  };
}
async function read(id: string) {
  const { plans } = await loadGroups();
  const plan = plans.find((p) => p.id === id)!;
  return { ...plan, ref: { id, revision: plan.revision } };
}
it("suggests alias domains across roles but skips free domains", async () => {
  const rows = (await loadGroups()).rows.filter((r) =>
    [buyer, other, vendor].includes(r.key),
  );
  expect(suggestGroups(rows)).toEqual([
    { keys: [buyer, vendor], score: 32, reasons: ["Domain · lake.example"] },
  ]);
});
it("rejects duplicate members, invalid sources, missing decisions and invalid survivors", async () => {
  const input = await request();
  for (const invalid of [
    { members: [...input.members, input.members[0]] },
    { sources: {} },
    { sources: { ...input.sources, customerTerms: vendor } },
    { survivor: "vendor:2" },
    { sources: { ...input.sources, unexpected: buyer } },
  ]) {
    await expect(saveGroup({ ...input, ...invalid }, userId)).rejects.toThrow();
  }
});
it("serializes overlapping drafts, tracks revisions and approvals, holds changed plans and releases members on removal", async () => {
  const input = await request();
  const draft = { ...input, intent: "draft", sources: {} };
  const attempts = await Promise.allSettled([
    saveGroup(draft, userId),
    saveGroup(draft, userId),
  ]);
  expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  const [stored] = await db
    .select()
    .from(plannedMerges)
    .where(eq(plannedMerges.createdBy, userId));
  expect(stored).toMatchObject({
    approvedAt: null,
    approvedBy: null,
    fieldChoices: { version: 2 },
  });
  const plan = await read(stored.id);
  expect(plan.status).toBe("Draft");
  const before = (await loadGroups()).progress;
  await saveGroup({ ...input, plan: plan.ref }, userId);
  await expect(saveGroup({ ...draft, plan: plan.ref }, userId)).rejects.toThrow(
    "plan changed",
  );
  const approved = await read(plan.id);
  expect(approved).toMatchObject({
    status: "Approved",
    approvedBy: fixture.actor.email,
    sources: {
      ...input.sources,
      customerAccount: buyer,
      vendorAccount: vendor,
      vendorTerms: vendor,
    },
  });
  expect(approved.approvedAt).toBeTruthy();
  expect((await loadGroups()).progress).toMatchObject({
    organizations: before.organizations - 2,
    accounts: before.accounts - 1,
    total: before.total,
  });
  const members = await db
    .select()
    .from(plannedMergeMembers)
    .where(eq(plannedMergeMembers.plannedMergeId, plan.id));
  expect(members.filter((m) => m.isSurvivor)).toMatchObject([
    { legacyType: "customer", legacyId: id },
  ]);
  expect(members.every((m) => m.approvedFingerprint)).toBe(true);
  await db
    .update(customers)
    .set({ paymentTerms: "Net 90" })
    .where(eq(customers.id, id));
  expect(await read(plan.id)).toMatchObject({
    status: "Needs review",
    changed: [buyer],
  });
  expect((await loadGroups()).progress.organizations).toBe(
    before.organizations,
  );
  await expect(
    saveGroup({ ...input, plan: approved.ref }, userId),
  ).rejects.toThrow("member changed");
  await saveGroup({ ...(await request()), plan: approved.ref }, userId);
  const reviewed = await read(plan.id);
  expect(reviewed.status).toBe("Approved");
  await db
    .insert(customerEmailAliases)
    .values({ customerId: id, email: "new@lake.example" });
  expect((await read(plan.id)).status).toBe("Needs review");
  await saveGroup(
    { ...(await request()), intent: "draft", plan: reviewed.ref },
    userId,
  );
  const edited = await read(plan.id);
  expect(edited.approvedAt).toBeNull();
  await saveGroup({ intent: "remove", ...edited.ref }, userId);
  expect(
    await db
      .select()
      .from(plannedMergeMembers)
      .where(eq(plannedMergeMembers.plannedMergeId, plan.id)),
  ).toEqual([]);
});
it("requires one contact for individuals and preserves both roles independently", async () => {
  const input = await request();
  const before = (await loadGroups()).progress;
  const sources = { ...input.sources, kind: other, primary: buyer };
  await expect(saveGroup({ ...input, sources }, userId)).rejects.toThrow(
    "exactly one",
  );
  const into = { [vendor]: buyer, [other]: buyer };
  await expect(
    saveGroup({ ...input, sources, contacts: { into, fields: {} } }, userId),
  ).rejects.toThrow("contact differences");
  const contacts = {
    into,
    fields: { [buyer]: { person: other, email: vendor } },
  };
  const planId = await saveGroup({ ...input, sources, contacts }, userId);
  const plan = await read(planId!);
  expect(plan.contacts).toEqual(contacts);
  expect(plan.sources).toMatchObject({
    primary: buyer,
    customerAccount: buyer,
    vendorAccount: vendor,
  });
  expect((await loadGroups()).progress).toMatchObject({
    contacts: before.contacts - 2,
    accounts: before.accounts - 1,
  });
  await saveGroup({ intent: "remove", ...plan.ref }, userId);
});
it("reads older business plans and holds previously approved multi-contact individuals", async () => {
  const input = await request();
  const id = (await saveGroup(input, userId))!;
  const saved = await read(id);
  try {
    for (const kind of [buyer, other]) {
      await db
        .update(plannedMerges)
        .set({
          fieldChoices: {
            version: 1,
            revision: saved.revision,
            sources: { ...saved.sources, kind },
            fingerprints: Object.fromEntries(
              input.members.map((m) => [m.key, m.fingerprint]),
            ),
          },
        })
        .where(eq(plannedMerges.id, id));
      expect((await read(id)).status).toBe(
        kind === buyer ? "Approved" : "Needs review",
      );
    }
  } finally {
    await saveGroup({ intent: "remove", ...saved.ref }, userId);
  }
});
it("allows Switch planning and requires a transfer choice when two accounts could transfer", async () => {
  await db
    .update(cutoverState)
    .set({ stage: "switch" })
    .where(eq(cutoverState.id, 1));
  const input = { ...(await request()), survivor: vendor };
  await expect(saveGroup(input, userId)).rejects.toThrow(
    "Customer account to keep",
  );
  const planId = await saveGroup(
    { ...input, sources: { ...input.sources, customerAccount: other } },
    userId,
  );
  const saved = await read(planId!);
  expect(saved.sources).toMatchObject({
    customerAccount: other,
    vendorAccount: vendor,
  });
  await saveGroup({ intent: "remove", ...saved.ref }, userId);
});
it("blocks a submission opened before maintenance and keeps its draft intact", async () => {
  const input = await request();
  const id = await saveGroup({ ...input, intent: "draft" }, userId);
  const plan = await read(id!);
  await db
    .update(cutoverState)
    .set({ maintenanceGate: true })
    .where(eq(cutoverState.id, 1));
  try {
    expect((await loadGroups()).editable).toBe(false);
    await expect(
      saveGroup({ ...input, plan: plan.ref }, userId),
    ).rejects.toThrow("maintenance");
    await expect(
      saveGroup({ intent: "remove", ...plan.ref }, userId),
    ).rejects.toThrow("maintenance");
    expect((await read(id!)).status).toBe("Draft");
  } finally {
    await db
      .update(cutoverState)
      .set({ maintenanceGate: false })
      .where(eq(cutoverState.id, 1));
    await saveGroup({ intent: "remove", ...plan.ref }, userId);
  }
});
it("refuses archived members and writes after Unlock", async () => {
  const input = await request();
  await db
    .update(customers)
    .set({ isArchived: true })
    .where(eq(customers.id, id));
  await expect(saveGroup(input, userId)).rejects.toThrow("archived");
  await db
    .update(cutoverState)
    .set({ stage: "unlocked" })
    .where(eq(cutoverState.id, 1));
  await expect(saveGroup(input, userId)).rejects.toThrow("Shadow or Switch");
});
