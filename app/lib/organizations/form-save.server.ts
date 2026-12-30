import { switchAudit } from "./audit.server";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  accounts,
  addresses,
  contacts,
  contactEmailAliases,
  customers,
  customerEmailAliases,
  organizationContacts,
  organizations,
  vendors,
} from "../db/schema";
import { lockAccountOrganization } from "./account-lock.server";
import { computeChanges, type Snapshot } from "./differences";
import type { LegacyType } from "./mapping";
import type { Tx } from "./snapshot.server";
import { lockStage, GateError } from "./stage.server";
import { applyChanges } from "./sync.server";

// Scope the shared mapping to the record locked by this form save. No global
// Sync and no authority to repair unrelated drift while saving a form.
export async function loadForm(
  tx: Tx,
  type: LegacyType,
  id: number,
): Promise<Snapshot> {
  const customer = type === "customer";
  const orgs = await tx
    .select()
    .from(organizations)
    .where(
      eq(
        customer
          ? organizations.legacyCustomerId
          : organizations.legacyVendorId,
        id,
      ),
    );
  const ids = orgs.map((row) => row.id);
  const links = await tx
    .select()
    .from(organizationContacts)
    .where(inArray(organizationContacts.organizationId, ids));
  const people = links.map((row) => row.contactId);
  return {
    customers: customer
      ? await tx.select().from(customers).where(eq(customers.id, id))
      : [],
    vendors: customer
      ? []
      : await tx.select().from(vendors).where(eq(vendors.id, id)),
    customerEmailAliases: customer
      ? await tx
          .select()
          .from(customerEmailAliases)
          .where(eq(customerEmailAliases.customerId, id))
      : [],
    organizations: orgs,
    organizationContacts: links,
    accounts: await tx
      .select()
      .from(accounts)
      .where(inArray(accounts.organizationId, ids)),
    addresses: await tx
      .select()
      .from(addresses)
      .where(inArray(addresses.organizationId, ids)),
    contacts: await tx
      .select()
      .from(contacts)
      .where(inArray(contacts.id, people)),
    contactEmailAliases: await tx
      .select()
      .from(contactEmailAliases)
      .where(inArray(contactEmailAliases.contactId, people)),
    customerAttachments: [],
    vendorAttachments: [],
    customerCommunications: [],
    organizationAttachments: [],
    organizationCommunications: [],
    quotes: [],
    orders: [],
    parts: [],
  };
}

export function saveForm<T extends { id: number }>(
  type: LegacyType,
  id: number | null,
  request: object,
  userId: string | undefined,
  write: (tx: Tx) => Promise<T>,
) {
  return db.transaction((tx) =>
    saveFormLocked(tx, type, id, request, userId, write),
  );
}

export async function saveFormLocked<T extends { id: number }>(
  tx: Tx,
  type: LegacyType,
  id: number | null,
  request: object,
  userId: string | undefined,
  write: (tx: Tx) => Promise<T>,
) {
  const state = await lockStage(tx, "share");
  if (state.maintenanceGate || state.stage === "unlocked")
    throw new GateError("Forms are locked");
  if (state.stage === "shadow") return write(tx);
  let before: Snapshot | null = null;
  if (id !== null) {
    const key =
      type === "customer" ? accounts.legacyCustomerId : accounts.legacyVendorId;
    await lockAccountOrganization(tx, eq(key, id), "no key update");
    const [account] = await tx
      .select()
      .from(accounts)
      .where(eq(key, id))
      .for("update");
    if (!account || account.isArchived)
      throw new GateError("Missing or archived account");
    const table = type === "customer" ? customers : vendors;
    await tx
      .select({ id: table.id })
      .from(table)
      .where(eq(table.id, id))
      .for("update");
    before = await loadForm(tx, type, id);
    if (computeChanges(before).changes.length)
      throw new GateError("Resolve differences before editing");
  }
  const saved = await write(tx);
  const changes = computeChanges(await loadForm(tx, type, saved.id));
  if (
    changes.changes.some(
      (c) => !c.fixable || c.legacyType !== type || c.legacyId !== saved.id,
    )
  )
    throw new GateError("Unexpected changes to this account");
  await applyChanges(tx, changes);
  const after = await loadForm(tx, type, saved.id);
  if (computeChanges(after).changes.length)
    throw new GateError("Inconsistent double save");
  await tx.insert(switchAudit).values({
    actor: userId ?? "staff-form",
    accountId: after.accounts[0].id,
    operation: id === null ? "create" : "save",
    request,
    before: before ?? {},
    after,
  });
  return saved;
}
