import { and, eq, sql } from "drizzle-orm";
import type { Actor } from "../authorization/authorize";
import { assertAuthorized } from "../authorization/authorize";
import { mergeContacts, mergeOrganizations } from "../customer-merge.server";
import { db } from "../db";
import {
  accounts,
  actionItems,
  addresses,
  contacts,
  organizations,
  cutoverState,
  eventLogs,
  notes,
  plannedMerges,
} from "../db/schema";
import { createEvent } from "../events";
import {
  computeChanges,
  type ExistingParty,
  type Snapshot,
  type PartyKey,
} from "./differences";
import { loadGroupsIn, resolveGroup } from "./groups.server";
import { planContacts } from "./groups";
import { loadSnapshot, type Tx } from "./snapshot.server";
import {
  changeStageLocked,
  CUTOVER_EVENT_ENTITY,
  GateError,
  lockStage,
} from "./stage.server";

type Staff = Extract<Actor, { kind: "staff" }>;

// Commit the drain before any snapshot is taken. A failed confirmation or
// migration must leave this row closed, including after process restarts.
export async function drainSwitch(actor: Staff) {
  assertAuthorized(actor, "cutover.unlock");
  return db.transaction(async (tx) => {
    const state = await lockStage(tx, "update");
    if (state.stage !== "switch" || state.maintenanceGate)
      throw new GateError("Expected open Switch");
    await tx
      .update(cutoverState)
      .set({ maintenanceGate: true })
      .where(eq(cutoverState.id, 1));
    const event = await createEvent(
      {
        ...CUTOVER_EVENT_ENTITY,
        eventType: "cutover_drain",
        eventCategory: "system",
        title: "Switch writes paused for snapshot",
        userId: actor.userId,
      },
      tx,
    );
    return event.id;
  });
}

async function rekey(tx: Tx) {
  const rows = await tx.select().from(accounts);
  const ids = new Map(
    rows.map((a) => [
      a.type + ":" + (a.legacyCustomerId ?? a.legacyVendorId),
      a.id,
    ]),
  );
  function translate(type: string, value: unknown) {
    const id = ids.get(type + ":" + String(value));
    if (!id)
      throw new GateError("Unmapped " + type + " reference " + String(value));
    return id;
  }
  for (const table of [notes, eventLogs, actionItems]) {
    for (const type of ["customer", "vendor"]) {
      const refs = await tx
        .selectDistinct({ value: table.entityId })
        .from(table)
        .where(eq(table.entityType, type));
      for (const { value } of refs) {
        if (value === null) continue;
        const id = translate(type, value);
        await tx
          .update(table)
          .set({ entityId: id })
          .where(and(eq(table.entityType, type), eq(table.entityId, value)));
      }
    }
  }
  const reviews = await tx
    .select()
    .from(actionItems)
    .where(
      and(
        eq(actionItems.type, "customer_match_review"),
        eq(actionItems.status, "active"),
      ),
    );
  for (const review of reviews) {
    const { candidateCustomerIds, attachedCustomerId } = review.metadata;
    if (!Array.isArray(candidateCustomerIds))
      throw new GateError("Malformed match review");
    await tx
      .update(actionItems)
      .set({
        metadata: {
          ...review.metadata,
          candidateCustomerIds: candidateCustomerIds.map((id) =>
            translate("customer", id),
          ),
          ...(attachedCustomerId == null
            ? {}
            : {
                attachedCustomerId: translate("customer", attachedCustomerId),
              }),
        },
      })
      .where(eq(actionItems.id, review.id));
  }
}

// Switch still mirrors legacy vendors. Move IDs before any approved plan
// changes primary contacts or combines organizations.
export async function moveVendorDiscordIds(tx: Tx) {
  await tx.execute(sql`
    UPDATE contacts c SET discord_id = a.discord_id
    FROM accounts a JOIN organization_contacts l ON l.organization_id = a.organization_id
    WHERE a.type = 'vendor' AND a.discord_id IS NOT NULL
      AND l.is_primary AND NOT l.is_archived AND l.contact_id = c.id
      AND c.discord_id IS NULL
  `);
  const missing = await tx.execute(sql`
    SELECT 1 FROM accounts a WHERE a.type = 'vendor' AND a.discord_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM organization_contacts l JOIN contacts c ON c.id = l.contact_id
        WHERE l.organization_id = a.organization_id AND l.is_primary AND NOT l.is_archived
          AND c.discord_id = a.discord_id
      ) LIMIT 1
  `);
  if (missing.length) throw new GateError("Cannot assign a vendor Discord ID to its primary contact");
  await tx.execute(sql`UPDATE accounts SET discord_id = NULL WHERE type = 'vendor' AND discord_id IS NOT NULL`);
}

async function applyPlans(
  tx: Tx,
  actor: Staff,
  parties: Map<PartyKey, ExistingParty>,
  snapshot: Snapshot,
) {
  const { plans, rows } = await loadGroupsIn(tx);
  await moveVendorDiscordIds(tx);
  const applied: string[] = [];
  const held: string[] = [];
  for (const plan of plans) {
    if (plan.status === "Draft") continue;
    const members = rows.filter((r) => plan.keys.includes(r.key));
    const { groups } = planContacts(members, plan.contacts);
    // Older plans have one Discord choice for the entire organization.
    // Never guess if a separate person also has conflicting identities.
    const ambiguous = groups.some((group) =>
      !group.members.some((r) => r.key === plan.sources.discordId) &&
      new Set(group.members.map((r) => r.discordId).filter(Boolean)).size > 1);
    if (plan.status !== "Approved" || ambiguous) {
      held.push(plan.id);
      await tx
        .update(plannedMerges)
        .set({ status: "held_back", statusDetail: "Review required at Unlock" })
        .where(eq(plannedMerges.id, plan.id));
      continue;
    }
    const sources = resolveGroup(members, { ...plan, intent: "approve" });
    const party = (key: string) => {
      const row = parties.get(key as PartyKey);
      if (!row?.contactId) throw new GateError("Missing member " + key);
      return { ...row, contactId: row.contactId };
    };
    const survivorId = party(plan.survivor).organizationId;
    // Fold duplicate people first, while their original memberships still
    // exist. Every field choice points directly at a member of this group.
    for (const group of groups) {
      for (const member of group.members) {
        if (member.key === group.person.key) continue;
        const take = (field: string) =>
          group.choices.find((c) => c.field === field)?.chosen?.key ===
          member.key
            ? ("merged" as const)
            : ("survivor" as const);
        await mergeContacts(
          {
            survivorId: party(group.person.key).contactId,
            mergedId: party(member.key).contactId,
            choices: {
              name: take("person"),
              title: take("title"),
              email: take("email"),
              phone: take("phone"),
              discordId: sources.discordId === member.key ? "merged" : "survivor",
            },
          },
          actor,
          tx,
        );
      }
      if (group.members.length > 1) {
        // The manual merge normalizes text and fills blanks. Preserve the
        // approved spelling and only apply a Discord choice to its own person.
        const selected = group.members.find((r) => r.key === sources.discordId);
        const person = group.person;
        const [saved] = await tx.update(contacts).set({
          name: person.person, title: person.title, email: person.email, phone: person.phone,
          ...(selected ? { discordId: selected.discordId } : {}),
        }).where(and(eq(contacts.id, party(person.key).contactId), eq(contacts.isArchived, false)))
          .returning({ id: contacts.id });
        if (!saved) throw new GateError("Approved contact did not survive");
      }
    }
    // A missing role is reparented by the first merge. Start with the
    // approved account, then fold any other account of that type into it.
    const ordered = new Set([
      sources.customerAccount,
      sources.vendorAccount,
      ...plan.keys,
    ]);
    for (const key of ordered) {
      if (!key || key === plan.survivor) continue;
      const take = (source?: string) =>
        source === key ? ("merged" as const) : ("survivor" as const);
      await mergeOrganizations(
        {
          survivorId,
          mergedId: party(key).organizationId,
          choices: {
            name: take(sources.name),
            kind: take(sources.kind),
            primaryContact: take(sources.primary),
            defaultShippingAddress: take(sources.shipping),
            customerPaymentTerms: take(sources.customerTerms),
            customerBillingAddress: take(sources.customerBilling),
            vendorPaymentTerms: take(sources.vendorTerms),
            vendorBillingAddress: take(sources.vendorBilling),
            vendorNotes: take(sources.notes),
          },
        },
        actor,
        tx,
      );
    }
    const [kept] = await tx.update(organizations)
      .set({ name: members.find((r) => r.key === sources.name)!.name })
      .where(and(eq(organizations.id, survivorId), eq(organizations.isArchived, false)))
      .returning({ id: organizations.id });
    if (!kept) throw new GateError("Approved organization did not survive");
    // A manual merge fills blanks. An approved plan can explicitly keep
    // a blank, so restore the exact choices from the checked pre-merge rows.
    const accountAt = (key: string) => {
      const id = party(key).accountId;
      const row = snapshot.accounts.find((a) => a.id === id);
      if (!row) throw new GateError("Missing approved account");
      return row;
    };
    for (const role of ["customer", "vendor"] as const) {
      const owner = sources[role === "customer" ? "customerAccount" : "vendorAccount"];
      if (!owner) continue;
      const [saved] = await tx.update(accounts).set({
        paymentTerms: accountAt(sources[role === "customer" ? "customerTerms" : "vendorTerms"]!).paymentTerms,
        billingAddressId: accountAt(sources[role === "customer" ? "customerBilling" : "vendorBilling"]!).billingAddressId,
        ...(role === "vendor" ? {
          notes: accountAt(sources.notes!).notes,
          legacyAddress: accountAt(sources.legacyAddress!).legacyAddress,
        } : {}),
      }).where(and(eq(accounts.id, party(owner).accountId), eq(accounts.organizationId, survivorId),
        eq(accounts.isArchived, false))).returning({ id: accounts.id });
      if (!saved) throw new GateError("Approved account did not survive");
    }
    const shippingOrg = party(sources.shipping!).organizationId;
    const selected = snapshot.addresses.find((a) =>
      a.organizationId === shippingOrg && a.isDefaultShipping && !a.isArchived);
    await tx.update(addresses).set({ isDefaultShipping: false }).where(and(
      eq(addresses.organizationId, survivorId), eq(addresses.isDefaultShipping, true), eq(addresses.isArchived, false)));
    if (selected) {
      const [saved] = await tx.update(addresses).set({ isDefaultShipping: true }).where(and(
        eq(addresses.id, selected.id), eq(addresses.organizationId, survivorId), eq(addresses.isArchived, false)))
        .returning({ id: addresses.id });
      if (!saved) throw new GateError("Approved shipping address did not survive");
    }
    await tx
      .update(plannedMerges)
      .set({ status: "applied", appliedAt: new Date(), result: { survivorId } })
      .where(eq(plannedMerges.id, plan.id));
    applied.push(plan.id);
  }
  return { applied, held };
}

export async function lastDrainId(reader: Tx | typeof db = db) {
  const [drain] = await reader
    .select({ id: eventLogs.id })
    .from(eventLogs)
    .where(
      and(
        eq(eventLogs.entityType, "system"),
        eq(eventLogs.entityId, "cutover"),
        eq(eventLogs.eventType, "cutover_drain"),
        sql`not exists (select 1 from event_logs r where r.event_type = 'cutover_resume'
          and r.metadata->>'drainId' = ${eventLogs.id}::text)`,
      ),
    )
    .orderBy(sql`${eventLogs.createdAt} desc`)
    .limit(1);
  return drain?.id;
}

export async function resumeWrites(actor: Staff, drainId: string, confirmation: string) {
  assertAuthorized(actor, "cutover.unlock");
  if (confirmation !== "RESUME") throw new GateError("Type RESUME to cancel this pause.");
  await db.transaction(async (tx) => {
    const state = await lockStage(tx, "update");
    if (!state.maintenanceGate || state.stage === "unlocked" || !drainId || await lastDrainId(tx) !== drainId)
      throw new GateError("Stale snapshot boundary");
    await tx.update(cutoverState).set({ maintenanceGate: false }).where(eq(cutoverState.id, 1));
    await createEvent({
      ...CUTOVER_EVENT_ENTITY, eventType: "cutover_resume", eventCategory: "system",
      title: "Snapshot pause cancelled", userId: actor.userId, metadata: { drainId, stage: state.stage },
    }, tx);
  });
}

export async function unlock(
  actor: Staff,
  proof: {
    drainId: string;
    snapshotId: string;
    verified: boolean;
    confirmation: string;
  },
) {
  assertAuthorized(actor, "cutover.unlock");
  if (
    !proof.verified ||
    !proof.snapshotId.trim() ||
    proof.confirmation !== "UNLOCK"
  )
    throw new GateError("Verified snapshot and typed confirmation required");
  return db.transaction(async (tx) => {
    const state = await lockStage(tx, "update");
    if (state.stage !== "switch" || !state.maintenanceGate)
      throw new GateError("Expected drained Switch");
    if (!proof.drainId || (await lastDrainId(tx)) !== proof.drainId)
      throw new GateError("Stale snapshot boundary");
    const snapshot = await loadSnapshot(tx);
    const check = computeChanges(snapshot);
    if (check.changes.length) throw new GateError("Check found differences");
    await rekey(tx);
    // Other transactions still see closed Switch until commit. Ordinary
    // merge code on this connection can now enforce its Unlocked guard.
    await changeStageLocked(tx, "unlocked", { actor, source: "user" });
    await tx
      .update(cutoverState)
      .set({ maintenanceGate: false })
      .where(eq(cutoverState.id, 1));
    const { backfillTransactionAddresses } = await import("../transaction-addresses.server");
    await backfillTransactionAddresses(tx);
    const report = await applyPlans(tx, actor, check.parties, snapshot);
    await createEvent(
      {
        ...CUTOVER_EVENT_ENTITY,
        eventType: "cutover_unlock",
        eventCategory: "system",
        userId: actor.userId,
        title: "Organizations unlocked",
        metadata: {
          ...report,
          snapshotId: proof.snapshotId,
          drainId: proof.drainId,
        },
      },
      tx,
    );
    return report;
  });
}
