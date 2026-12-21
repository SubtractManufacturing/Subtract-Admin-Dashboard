import { switchAudit } from "./audit.server";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import {
  accounts,
  contacts,
  customers,
  organizationContacts,
  organizations,
  vendors,
} from "../db/schema";
import { mapLegacyNames } from "./mapping";
import { requireSwitch, type StageActor } from "./stage.server";
import type { Tx } from "./snapshot.server";

const field = z.string().trim().min(1);
const edit = z
  .strictObject({
    organizationName: field.optional(),
    contactName: field.nullable().optional(),
    phone: field.nullable().optional(),
    title: field.nullable().optional(),
    paymentTerms: field.nullable().optional(),
  })
  .refine((value) => Object.values(value).some((v) => v !== undefined));

async function readParty(tx: Tx, id: string) {
  const rows = await tx
    .select({
      account: accounts,
      organization: organizations,
      contact: contacts,
    })
    .from(accounts)
    .innerJoin(organizations, eq(accounts.organizationId, organizations.id))
    .innerJoin(
      organizationContacts,
      eq(organizationContacts.organizationId, organizations.id),
    )
    .innerJoin(contacts, eq(contacts.id, organizationContacts.contactId))
    .where(and(eq(accounts.id, id), eq(organizationContacts.isPrimary, true)));
  if (rows.length !== 1)
    throw new Error("Expected one account and primary contact");
  return rows[0];
}

export function getSwitchParty(id: string) {
  return db.transaction(async (tx) => {
    await requireSwitch(tx);
    return readParty(tx, id);
  });
}

type Party = Awaited<ReturnType<typeof readParty>>;
type Legacy = typeof customers.$inferSelect | typeof vendors.$inferSelect;
type Evidence = Party & { legacy: Legacy };

// Compare intended business fields independently of Check. Check alone
// cannot detect the same incorrect value written to both sides.
export function reconcileEdit(
  input: unknown,
  before: Evidence,
  after: Evidence,
) {
  const request = edit.parse(input);
  const expected = structuredClone(before);
  const { organizationName, contactName, phone, title, paymentTerms } = request;
  if (organizationName !== undefined)
    expected.organization.name = organizationName;
  if (contactName !== undefined) expected.contact.name = contactName;
  if (phone !== undefined)
    expected.contact.phone = expected.legacy.phone = phone;
  if (title !== undefined)
    expected.contact.title = expected.legacy.title = title;
  if (paymentTerms !== undefined)
    expected.account.paymentTerms = expected.legacy.paymentTerms = paymentTerms;
  const names = mapLegacyNames(after.legacy);
  if (
    names.organizationName !== expected.organization.name ||
    names.kind !== expected.organization.kind ||
    names.contactName !== expected.contact.name
  )
    return false;
  if (organizationName !== undefined) {
    if (before.organization.kind === "business")
      expected.legacy.companyName = organizationName;
    else expected.legacy.displayName = organizationName;
  }
  if (
    contactName !== undefined ||
    mapLegacyNames(expected.legacy).contactName !== expected.contact.name
  )
    expected.legacy.contactName = expected.contact.name;
  for (const key of ["legacy", "organization", "contact", "account"] as const)
    expected[key].updatedAt = after[key].updatedAt;
  return isDeepStrictEqual(expected, after);
}

export async function editSwitchParty(
  id: string,
  input: unknown,
  actor: StageActor,
) {
  const request = edit.parse(input);
  return db.transaction(async (tx) => {
    await requireSwitch(tx);
    const [account] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, id))
      .for("update");
    if (!account || account.isArchived) throw new Error("No active account");
    const legacyId = account.legacyCustomerId ?? account.legacyVendorId;
    if (legacyId === null) throw new Error("Account has no legacy id");
    const table = account.type === "customer" ? customers : vendors;
    const [legacy] = await tx
      .select()
      .from(table)
      .where(eq(table.id, legacyId))
      .for("update");
    if (!legacy) throw new Error("Missing legacy row");
    const before = { ...(await readParty(tx, id)), legacy };
    const original = mapLegacyNames(legacy);
    if (
      original.organizationName !== before.organization.name ||
      original.kind !== before.organization.kind ||
      original.contactName !== before.contact.name
    )
      throw new Error("Inconsistent names");
    const { organizationName, contactName, phone, title, paymentTerms } =
      request;
    const updatedAt = new Date();
    const patch = {
      ...(organizationName !== undefined
        ? before.organization.kind === "business"
          ? { companyName: organizationName }
          : { displayName: organizationName }
        : {}),
      phone,
      title,
      paymentTerms,
      contactName,
      updatedAt,
    };
    if (
      contactName === undefined &&
      mapLegacyNames({ ...legacy, ...patch, contactName: legacy.contactName })
        .contactName !== before.contact.name
    )
      patch.contactName = before.contact.name;
    const [saved] = await tx
      .update(table)
      .set(patch)
      .where(eq(table.id, legacyId))
      .returning();
    if (organizationName !== undefined)
      await tx
        .update(organizations)
        .set({ name: organizationName, updatedAt })
        .where(eq(organizations.id, account.organizationId));
    if (contactName !== undefined || phone !== undefined || title !== undefined)
      await tx
        .update(contacts)
        .set({ name: contactName, phone, title, updatedAt })
        .where(eq(contacts.id, before.contact.id));
    if (paymentTerms !== undefined)
      await tx
        .update(accounts)
        .set({ paymentTerms, updatedAt })
        .where(eq(accounts.id, id));
    const after = { ...(await readParty(tx, id)), legacy: saved };
    if (!reconcileEdit(request, before, after))
      throw new Error(
        "Edit cannot be represented without changing other fields",
      );
    await tx
      .insert(switchAudit)
      .values({
        actor: actor.userId,
        accountId: id,
        operation: "edit",
        request: input,
        before,
        after,
      });
    return after;
  });
}
