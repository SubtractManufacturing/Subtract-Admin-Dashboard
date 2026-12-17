import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, desc } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import {
  customers,
  vendors,
  customerEmailAliases,
  cutoverState,
  plannedMerges,
  plannedMergeMembers,
  users,
} from "../db/schema";
import {
  decisions,
  planContacts,
  fields,
  type GroupChoices,
  type GroupRow,
  type Sources,
} from "./groups";
import { mapLegacyParty, type LegacyPartyRow } from "./mapping";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
function canPlan(state: typeof cutoverState.$inferSelect | undefined) {
  return (
    !!state &&
    !state.maintenanceGate &&
    (state.stage === "shadow" || state.stage === "switch")
  );
}
const memberKey = z.string().regex(/^(customer|vendor):[1-9]\d{0,9}$/);
const sources = z.partialRecord(z.enum(fields), memberKey);
const contacts = z.strictObject({
  into: z.record(memberKey, memberKey),
  fields: z.record(
    memberKey,
    z.partialRecord(z.enum(["person", "title", "email", "phone"]), memberKey),
  ),
});
const choicesSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  contacts: contacts.default({ into: {}, fields: {} }),
  revision: z.uuid(),
  sources,
  fingerprints: z.record(memberKey, z.string()),
});
const reference = z.strictObject({ id: z.uuid(), revision: z.uuid() });
const command = z.union([
  reference.extend({ intent: z.literal("remove") }),
  z.strictObject({
    intent: z.enum(["draft", "approve"]),
    plan: reference.nullable(),
    survivor: memberKey,
    members: z
      .array(z.strictObject({ key: memberKey, fingerprint: z.string() }))
      .min(2),
    sources,
    contacts: contacts.default({ into: {}, fields: {} }),
    note: z.string().trim().max(2000),
  }),
]);
export class GroupError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}
function project(row: LegacyPartyRow): GroupRow {
  const party = mapLegacyParty(row);
  const { type, id, displayName, companyName, contactName } = row;
  const { name: person, title, email, phone } = party.contact;
  const {
    paymentTerms: terms,
    discordId,
    notes,
    legacyAddress,
  } = party.account;
  return {
    key: type + ":" + id,
    type,
    id,
    displayName,
    companyName,
    contactName,
    fingerprint: createHash("sha256").update(JSON.stringify(row)).digest("hex"),
    name: party.organization.name,
    kind: party.organization.kind,
    person,
    title,
    email,
    phone,
    aliases: party.aliases,
    shipping: party.shippingAddress,
    billing: party.billingAddress,
    terms,
    discordId,
    notes,
    legacyAddress,
  };
}

// Lock only selected parties on save. Their FK locks also serialize alias inserts.
async function loadRows(tx: Tx, keys?: string[]) {
  const ids = (type: string) =>
    keys
      ?.filter((k) => k.startsWith(type + ":"))
      .map((k) => Number(k.split(":")[1])) ?? [];
  const c = tx
    .select()
    .from(customers)
    .where(
      and(
        eq(customers.isArchived, false),
        keys ? inArray(customers.id, ids("customer")) : undefined,
      ),
    )
    .orderBy(customers.id);
  const v = tx
    .select()
    .from(vendors)
    .where(
      and(
        eq(vendors.isArchived, false),
        keys ? inArray(vendors.id, ids("vendor")) : undefined,
      ),
    )
    .orderBy(vendors.id);
  const a = tx
    .select()
    .from(customerEmailAliases)
    .where(
      keys
        ? inArray(customerEmailAliases.customerId, ids("customer"))
        : undefined,
    )
    .orderBy(customerEmailAliases.email);
  const buyers = await (keys ? c.for("update") : c);
  const shops = await (keys ? v.for("update") : v);
  const aliases = await (keys ? a.for("update") : a);
  return [
    ...buyers.map((r) =>
      project({
        ...r,
        type: "customer",
        aliasEmails: aliases
          .filter((a) => a.customerId === r.id)
          .map((a) => a.email),
      }),
    ),
    ...shops.map((r) => project({ ...r, type: "vendor", aliasEmails: [] })),
  ];
}

export async function loadGroups() {
  return db.transaction(
    async (tx) => {
      const [state] = await tx
        .select()
        .from(cutoverState)
        .where(eq(cutoverState.id, 1));
      const rows = await loadRows(tx);
      const current = new Map(rows.map((r) => [r.key, r]));
      const records = await tx
        .select({ plan: plannedMerges, email: users.email })
        .from(plannedMerges)
        .leftJoin(users, eq(users.id, plannedMerges.approvedBy))
        .orderBy(desc(plannedMerges.updatedAt));
      const members = await tx
        .select()
        .from(plannedMergeMembers)
        .orderBy(plannedMergeMembers.legacyType, plannedMergeMembers.legacyId);
      const plans = records
        .filter(({ plan }) => plan.status !== "applied")
        .map(({ plan, email }) => {
          const data: GroupChoices = choicesSchema.parse(plan.fieldChoices);
          const entries = members.filter((m) => m.plannedMergeId === plan.id);
          const keys = entries.map((m) => m.legacyType + ":" + m.legacyId);
          const changed = keys.filter(
            (key, i) =>
              !current.has(key) ||
              current.get(key)?.fingerprint !==
                (plan.approvedAt
                  ? entries[i].approvedFingerprint
                  : data.fingerprints[key]),
          );
          const invalidIndividual =
            !!plan.approvedAt &&
            data.sources.kind &&
            current.get(data.sources.kind)?.kind === "individual" &&
            keys.length - Object.keys(data.contacts.into).length !== 1;
          const stale =
            invalidIndividual ||
            changed.length > 0 ||
            plan.status === "held_back";
          return {
            id: plan.id,
            revision: data.revision,
            sources: data.sources,
            contacts: data.contacts,
            keys,
            survivor: keys[entries.findIndex((m) => m.isSurvivor)],
            changed,
            note: plan.note ?? "",
            detail: invalidIndividual
              ? "An individual must have exactly one contact."
              : plan.statusDetail,
            approvedBy: email ?? plan.approvedBy,
            approvedAt: plan.approvedAt?.toISOString() ?? null,
            status: stale
              ? "Needs review"
              : plan.approvedAt && plan.approvedBy
                ? "Approved"
                : "Draft",
          };
        });
      const approved = plans.filter((p) => p.status === "Approved");
      const drafts = plans.filter((p) => p.status === "Draft").length;
      const reduction = approved.reduce((n, p) => n + p.keys.length - 1, 0);
      const folds = approved.reduce(
        (n, p) =>
          n +
          p.keys.length -
          new Set(p.keys.map((k) => current.get(k)?.type)).size,
        0,
      );
      return {
        rows,
        plans,
        editable: canPlan(state),
        progress: {
          approved: approved.length,
          drafts,
          stale: plans.length - approved.length - drafts,
          total: rows.length,
          organizations: rows.length - reduction,
          contacts:
            rows.length -
            approved.reduce(
              (n, p) => n + Object.keys(p.contacts.into).length,
              0,
            ),
          accounts: rows.length - folds,
        },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function saveGroup(raw: unknown, userId: string) {
  const parsed = command.safeParse(raw);
  if (!parsed.success)
    throw new GroupError(
      "Check the group, field choices and note. Select at least two members.",
      400,
    );
  const input = parsed.data;
  return db.transaction(async (tx) => {
    // A single writer across all plans, also excluding stage changes until commit.
    const [state] = await tx
      .select()
      .from(cutoverState)
      .where(eq(cutoverState.id, 1))
      .for("update");
    if (!canPlan(state))
      throw new GroupError(
        "Groups can only be planned in Shadow or Switch with maintenance off.",
      );
    const ref = input.intent === "remove" ? input : input.plan;
    if (ref) {
      const [old] = await tx
        .select()
        .from(plannedMerges)
        .where(eq(plannedMerges.id, ref.id))
        .for("update");
      if (
        !old ||
        old.status === "applied" ||
        old.fieldChoices.revision !== ref.revision
      )
        throw new GroupError("This plan changed. Reload before editing it.");
    }
    if (input.intent === "remove") {
      await tx.delete(plannedMerges).where(eq(plannedMerges.id, input.id));
      return;
    }
    const keys = input.members.map((m) => m.key);
    if (
      new Set(keys).size !== keys.length ||
      !keys.includes(input.survivor) ||
      keys.some((k) => Number(k.split(":")[1]) > 2147483647)
    )
      throw new GroupError(
        "Choose distinct members and one survivor from the group.",
        400,
      );
    const rows = await loadRows(tx, keys);
    if (
      rows.length !== keys.length ||
      rows.some(
        (r) =>
          input.members.find((m) => m.key === r.key)?.fingerprint !==
          r.fingerprint,
      )
    )
      throw new GroupError(
        "A member changed or was archived. Reload and review the current records.",
      );
    const reserved = await tx.select().from(plannedMergeMembers);
    if (
      reserved.some(
        (m) =>
          m.plannedMergeId !== ref?.id &&
          keys.includes(m.legacyType + ":" + m.legacyId),
      )
    )
      throw new GroupError(
        "A member belongs to another plan. Reload to see its group.",
      );
    const people = planContacts(rows, input.contacts);
    if (!people.valid)
      throw new GroupError(
        "Choose valid contact members and field sources.",
        400,
      );
    const options = decisions(
      rows,
      input.survivor,
      input.sources,
      people.groups.map((g) => g.person),
    );
    const approved = input.intent === "approve";
    const resolved: Sources = {};
    for (const option of options) {
      if (option.selected) resolved[option.field] = option.selected;
      else if (approved)
        throw new GroupError(
          "Choose " + option.title + " before approval.",
          400,
        );
    }
    if (
      Object.entries(input.sources).some(
        ([field, key]) => resolved[field as keyof Sources] !== key,
      ) ||
      (approved && !resolved.name)
    )
      throw new GroupError("Select valid sources for the group fields.", 400);
    if (approved && !people.complete)
      throw new GroupError("Resolve contact differences before approval.", 400);
    if (
      approved &&
      rows.find((r) => r.key === resolved.kind)?.kind === "individual" &&
      people.groups.length !== 1
    )
      throw new GroupError("An individual must have exactly one contact.", 400);
    const fieldChoices: GroupChoices = {
      version: 2,
      contacts: input.contacts,
      revision: randomUUID(),
      sources: resolved,
      fingerprints: Object.fromEntries(rows.map((r) => [r.key, r.fingerprint])),
    };
    const now = new Date();
    const values = {
      fieldChoices,
      note: input.note || null,
      approvedAt: approved ? now : null,
      approvedBy: approved ? userId : null,
      updatedAt: now,
      status: "planned" as const,
      statusDetail: null,
    };
    const id = ref?.id ?? randomUUID();
    if (ref) {
      await tx
        .update(plannedMerges)
        .set(values)
        .where(eq(plannedMerges.id, id));
      await tx
        .delete(plannedMergeMembers)
        .where(eq(plannedMergeMembers.plannedMergeId, id));
    } else
      await tx
        .insert(plannedMerges)
        .values({ ...values, id, createdBy: userId });
    await tx.insert(plannedMergeMembers).values(
      rows.map((r) => ({
        plannedMergeId: id,
        legacyType: r.type,
        legacyId: r.id,
        isSurvivor: r.key === input.survivor,
        approvedFingerprint: approved ? r.fingerprint : null,
      })),
    );
    return id;
  });
}
