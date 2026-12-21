import { createQuote, updateQuote } from "../quotes";
import { repairLegacy, repairToken } from "./repair.server";
import { drainSwitch, resumeWrites, unlock } from "./unlock.server";
import { loadGroups, saveGroup } from "./groups.server";
import { eq, sql, inArray } from "drizzle-orm";
import {
  createAccount,
  addContact,
  addAddress,
  updateAccountProfile,
  archiveAccount,
} from "./accounts.server";
import { switchAudit } from "./audit.server";
import {
  archiveCustomer,
  createCustomer,
  updateCustomer,
} from "./legacy-customers.server";
import {
  archiveVendor,
  createVendor,
  updateVendor,
} from "./legacy-vendors.server";

import { afterAll, expect, it, vi } from "vitest";
import { createCutoverFixture } from "~/test/cutover-fixtures";
import { db } from "../db";
import {
  accounts,
  addresses,
  contacts,
  organizations,
  organizationContacts,
  customers,
  cutoverState,
  plannedMerges,
  notes,
} from "../db/schema";
import { runCheck } from "./check.server";
import { saveReview } from "./review.server";
import {
  recordShadowStage,
  startReleaseB,
  switchFromShadow,
} from "./stage.server";
import {
  editSwitchParty,
  getSwitchParty,
  reconcileEdit,
} from "./switch.server";
import { runSync } from "./sync.server";

const fixture = createCutoverFixture("switch");
const { actor } = fixture;
const enter = () => db.transaction((tx) => switchFromShadow(tx, actor));
afterAll(async () => {
  await db
    .update(cutoverState)
    .set({ maintenanceGate: false })
    .where(eq(cutoverState.id, 1));
  await db.update(cutoverState).set({ stage: "shadow" });
  await db
    .delete(plannedMerges)
    .where(eq(plannedMerges.createdBy, actor.userId));
  const copies = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(inArray(accounts.legacyCustomerId, fixture.customerIds));
  await db.delete(switchAudit).where(
    inArray(
      switchAudit.accountId,
      copies.map((row) => row.id),
    ),
  );
  await db.delete(switchAudit).where(eq(switchAudit.actor, actor.userId));
  await fixture.cleanup();
});

it("refuses stale reviews and drift, preserves fallback names and UUID through rollback", async () => {
  await recordShadowStage();
  await fixture.seedUser();
  const seen = await fixture.seedCustomer({ displayName: "Alice" });
  const id = seen.id;
  const approve = () =>
    saveReview({ type: "customer", id, seen, changes: {} }, actor);
  await expect(enter()).rejects.toThrow("Unreviewed");
  await approve();
  await expect(enter()).rejects.toThrow("differences");
  await runSync(actor);
  await enter();
  expect(await startReleaseB()).toBe("switch");
  await expect(runSync(actor)).rejects.toThrow("Shadow");
  const [account] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.legacyCustomerId, id));
  const uuid = account.id;
  const before = { ...(await getSwitchParty(uuid)), legacy: seen };
  const request = { organizationName: "Bob" };
  const after = await editSwitchParty(uuid, request, actor);
  expect(after.legacy).toMatchObject({
    displayName: "Bob",
    companyName: null,
    contactName: "Alice",
  });
  expect(after.contact.name).toBe("Alice");
  expect((await runCheck()).total).toBe(0);
  expect(reconcileEdit(request, before, after)).toBe(true);
  after.legacy.phone = after.contact.phone = "wrong";
  expect(reconcileEdit(request, before, after)).toBe(false);
  await expect(
    editSwitchParty(uuid, { contactName: null }, actor),
  ).rejects.toThrow("represented");
  await expect(
    editSwitchParty(uuid, { website: "example.invalid" }, actor),
  ).rejects.toThrow();
  expect((await runCheck()).total).toBe(0);
  expect(
    await db
      .select()
      .from(switchAudit)
      .where(eq(switchAudit.actor, actor.userId)),
  ).toHaveLength(1);
  await db
    .update(customers)
    .set({ phone: "drift" })
    .where(eq(customers.id, id));
  const token = repairToken((await runCheck()).differences, "customer", id)!;
  await db
    .update(customers)
    .set({ phone: "later" })
    .where(eq(customers.id, id));
  await expect(repairLegacy("customer", id, token, actor)).rejects.toThrow(
    "changed",
  );
  await repairLegacy(
    "customer",
    id,
    repairToken((await runCheck()).differences, "customer", id)!,
    actor,
  );
  expect((await runCheck()).total).toBe(0);
  const profile = await createAccount("customer", {
    name: "Sample",
    kind: "individual",
  });
  const [created] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.id, profile.id));
  fixture.customerIds.push(created.legacyCustomerId!);
  await expect(
    addContact(profile.organizationId, { name: "X" }),
  ).rejects.toThrow("Unlock");
  await expect(
    addAddress(profile.organizationId, { line1: "X" }),
  ).rejects.toThrow("Unlock");
  await expect(
    createAccount("vendor", {}, { organizationId: profile.organizationId }),
  ).rejects.toThrow("Unlock");
  await expect(
    updateAccountProfile("customer", profile.id, {
      website: "example.invalid",
    }),
  ).rejects.toThrow("Unlock");
  const renamed = await updateAccountProfile("customer", profile.id, {
    name: "New Name",
  });
  expect(renamed.contactName).toBe("Sample");
  const quote = await createQuote(
    { customerAccountId: uuid, quoteNumber: fixture.tag },
    actor,
  );
  expect(quote?.customerId).toBe(id);
  fixture.quoteIds.push(quote!.id);
  await updateQuote(quote!.id, { customerAccountId: profile.id }, actor);
  expect((await runCheck()).total).toBe(0);
  await archiveAccount(profile.id);
  expect((await runCheck()).total).toBe(0);
  const customer = await createCustomer(
    { displayName: "C", email: "c@example.invalid" },
    actor,
  );
  fixture.customerIds.push(customer.id);
  const vendor = await createVendor(
    { displayName: "V", companyName: "Vendor" },
    actor,
  );
  fixture.vendorIds.push(vendor.id);
  expect((await runCheck()).total).toBe(0);
  await updateCustomer(
    customer.id,
    { billingCity: "Town", shippingCity: "City", email: "new@example.invalid" },
    actor,
  );
  await updateVendor(
    vendor.id,
    { notes: "Synthetic", discordId: "example", paymentTerms: "Net 30" },
    actor,
  );
  expect((await runCheck()).total).toBe(0);
  await archiveCustomer(customer.id, actor);
  await archiveVendor(vendor.id, actor);
  expect((await runCheck()).total).toBe(0);
  await db.update(cutoverState).set({ maintenanceGate: true });
  await expect(editSwitchParty(uuid, request, actor)).rejects.toThrow(
    "Maintenance",
  );
  await db.update(cutoverState).set({ maintenanceGate: false });
  await recordShadowStage();
  await expect(editSwitchParty(uuid, request, actor)).rejects.toThrow(
    "Maintenance",
  );
  const [changed] = await db
    .update(customers)
    .set({ phone: "123" })
    .where(eq(customers.id, id))
    .returning();
  await runSync(actor);
  await expect(enter()).rejects.toThrow("Unreviewed");
  await saveReview({ type: "customer", id, seen: changed, changes: {} }, actor);
  await enter();
  expect((await getSwitchParty(uuid)).contact.phone).toBe("123");
  expect((await runCheck()).total).toBe(0);
}, 30000);

it("keeps groups separate until a verified Unlock and preserves both role UUIDs", async () => {
  await recordShadowStage();
  const staff = { ...actor, kind: "staff", role: "Admin", name: null } as const;
  const buyer = await fixture.seedCustomer({
    displayName: "Jane",
    companyName: "Company",
  });
  const shop = await fixture.seedVendor({
    displayName: "Jane",
    companyName: "Company",
  });
  const secondShop = await fixture.seedVendor({
    displayName: "JANE", companyName: "COMPANY", discordId: "123456789012345678",
  });
  await saveReview({ type: "vendor", id: secondShop.id, seen: secondShop, changes: {} }, actor);
  const shopKey = "vendor:" + secondShop.id;
  const extra = await fixture.seedCustomer({
    displayName: "Jane", companyName: "Company", paymentTerms: "Net 30",
    shippingAddressLine1: "Other dock", billingAddressLine1: "Other office",
  });
  await saveReview({ type: "customer", id: extra.id, seen: extra, changes: {} }, actor);
  const extraKey = "customer:" + extra.id;
  const note = await fixture.seedNote("customer", buyer.id);
  await saveReview(
    { type: "customer", id: buyer.id, seen: buyer, changes: {} },
    actor,
  );
  await saveReview(
    { type: "vendor", id: shop.id, seen: shop, changes: {} },
    actor,
  );
  const survivor = "customer:" + buyer.id;
  const other = "vendor:" + shop.id;
  const members = (await loadGroups()).rows
    .filter((r) => [survivor, other, extraKey, shopKey].includes(r.key))
    .map(({ key, fingerprint }) => ({ key, fingerprint }));
  await saveGroup(
    {
      intent: "approve",
      survivor,
      members,
      plan: null,
      sources: { name: shopKey, shipping: survivor, customerTerms: survivor, customerBilling: survivor,
        vendorAccount: other, discordId: other },
      note: "Same person",
      contacts: { into: { [other]: survivor, [extraKey]: survivor, [shopKey]: survivor },
        fields: { [survivor]: { person: shopKey } } },
    },
    actor.userId,
  );
  await runSync(actor);
  await enter();
  const [a] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.legacyCustomerId, buyer.id));
  const [b] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.legacyVendorId, shop.id));
  expect(a.organizationId).not.toBe(b.organizationId);
  const stale = await fixture.seedCustomer({
    displayName: "Other",
    companyName: "Old",
  });
  const staleShop = await fixture.seedVendor({
    displayName: "Other",
    companyName: "Old",
  });
  // Simulate two new double saves using the mapped data from a Shadow refresh.
  await recordShadowStage();
  for (const [type, seen] of [
    ["customer", stale],
    ["vendor", staleShop],
  ] as const)
    await saveReview({ type, id: seen.id, seen, changes: {} }, actor);
  await runSync(actor);
  await enter();
  const staleKeys = ["customer:" + stale.id, "vendor:" + staleShop.id];
  await saveGroup(
    {
      intent: "approve",
      survivor: staleKeys[0],
      members: (await loadGroups()).rows
        .filter((r) => staleKeys.includes(r.key))
        .map(({ key, fingerprint }) => ({ key, fingerprint })),
      plan: null,
      sources: { primary: staleKeys[0] },
      note: "Review if changed",
    },
    actor.userId,
  );
  const [changed] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.legacyCustomerId, stale.id));
  await updateAccountProfile("customer", changed.id, { phone: "555-0100" });
  let pending!: ReturnType<typeof drainSwitch>;
  await db.transaction(async (worker) => {
    await worker
      .select()
      .from(cutoverState)
      .where(eq(cutoverState.id, 1))
      .for("share");
    pending = drainSwitch(staff);
    await vi.waitFor(
      async () => {
        await worker.execute(sql`select pg_stat_clear_snapshot()`);
        const [blocked] =
          await worker.execute(sql`select exists(select 1 from pg_stat_activity
        where pg_backend_pid() = any(pg_blocking_pids(pid))) as waiting`);
        expect(blocked.waiting).toBe(true);
      },
      { timeout: 3000 },
    );
    await worker
      .update(customers)
      .set({ updatedAt: new Date() })
      .where(eq(customers.id, stale.id));
  });
  const drainId = await pending;
  const proof = {
    drainId,
    snapshotId: "synthetic-snapshot",
    verified: true,
    confirmation: "UNLOCK",
  };
  await expect(unlock(staff, { ...proof, verified: false })).rejects.toThrow(
    "snapshot",
  );
  await expect(unlock(staff, { ...proof, drainId: "stale" })).rejects.toThrow(
    "Stale",
  );
  await expect(getSwitchParty(a.id)).rejects.toThrow("Maintenance");
  await db
    .update(customers)
    .set({ phone: "unmatched" })
    .where(eq(customers.id, stale.id));
  await expect(unlock(staff, proof)).rejects.toThrow("differences");
  expect((await db.select().from(cutoverState))[0]).toMatchObject({
    stage: "switch",
    maintenanceGate: true,
  });
  await db
    .update(customers)
    .set({ phone: "555-0100" })
    .where(eq(customers.id, stale.id));
  await resumeWrites(staff, drainId, "RESUME");
  const fresh = await drainSwitch(staff);
  await expect(unlock(staff, proof)).rejects.toThrow("Stale");
  const report = await unlock(staff, { ...proof, drainId: fresh, snapshotId: "fresh" });
  const [org] = await db.select().from(organizations).where(eq(organizations.id, a.organizationId));
  expect(org.name).toBe("COMPANY");
  const people = await db.select({ name: contacts.name, discordId: contacts.discordId })
    .from(contacts).innerJoin(organizationContacts, eq(contacts.id, organizationContacts.contactId))
    .where(eq(organizationContacts.organizationId, a.organizationId));
  expect(people).toEqual([{ name: "JANE", discordId: null }]);
  const [kept] = await db.select().from(accounts).where(eq(accounts.id, a.id));
  expect(kept).toMatchObject({ paymentTerms: a.paymentTerms, billingAddressId: null });
  const locations = await db.select().from(addresses).where(eq(addresses.organizationId, a.organizationId));
  expect(locations.some((row) => row.isDefaultShipping)).toBe(false);
  expect(locations.some((row) => row.line1 === "Other dock")).toBe(true);
  expect(report.applied).toHaveLength(1);
  expect(report.held).toHaveLength(1);
  const [moved] = await db.select().from(accounts).where(eq(accounts.id, b.id));
  expect(moved).toMatchObject({
    organizationId: a.organizationId,
    isArchived: false,
  });
  const [rekeyed] = await db.select().from(notes).where(eq(notes.id, note.id));
  expect(rekeyed.entityId).toBe(a.id);
  await expect(recordShadowStage()).rejects.toThrow("Unlocked");
}, 30000);
