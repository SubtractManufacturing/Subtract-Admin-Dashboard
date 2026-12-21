import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { accounts, customers, vendors } from "../db/schema";
import { switchAudit } from "./audit.server";
import { computeChanges, type Difference } from "./differences";
import { loadForm } from "./form-save.server";
import { mapLegacyNames, type LegacyType } from "./mapping";
import { GateError, requireSwitch, type StageActor } from "./stage.server";

export function repairToken(rows: Difference[], type: LegacyType, id: number) {
  const changes = rows.filter(
    (r) => r.legacyType === type && r.legacyId === id,
  );
  if (
    !changes.length ||
    !changes.every((r) =>
      ["organization", "contact", "account", "address"].includes(r.area),
    )
  )
    return null;
  return createHash("sha256")
    .update(JSON.stringify(changes.map((r) => [r.area, r.detail]).sort()))
    .digest("hex");
}

// Repair only representable profile differences. Preserve unrelated legacy
// values and abort if the approved diff or the resulting mapping disagrees.
export async function repairLegacy(
  type: LegacyType,
  id: number,
  token: string,
  actor: StageActor,
) {
  return db.transaction(async (tx) => {
    await requireSwitch(tx);
    const table = type === "customer" ? customers : vendors;
    const column =
      type === "customer" ? accounts.legacyCustomerId : accounts.legacyVendorId;
    const [account] = await tx
      .select()
      .from(accounts)
      .where(eq(column, id))
      .for("update");
    const [legacy] = await tx
      .select()
      .from(table)
      .where(eq(table.id, id))
      .for("update");
    if (!account || !legacy) throw new GateError("Missing legacy mapping");
    const before = await loadForm(tx, type, id);
    const diff = computeChanges(before).changes;
    if (!token || token !== repairToken(diff, type, id))
      throw new GateError("Differences changed. Review Check again.");
    const [org] = before.organizations;
    const [person] = before.contacts;
    if (!org || !person || before.contacts.length !== 1)
      throw new GateError("Unexpected account shape");
    const patch: Record<string, unknown> = {};
    const replace = (key: string, value: unknown) => {
      if (Reflect.get(legacy, key) !== value) patch[key] = value;
    };
    const names = mapLegacyNames(legacy);
    if (names.kind !== org.kind || names.organizationName !== org.name) {
      replace("companyName", org.kind === "business" ? org.name : null);
      if (org.kind === "individual") replace("displayName", org.name);
    }
    if (mapLegacyNames({ ...legacy, ...patch }).contactName !== person.name)
      replace("contactName", person.name);
    for (const key of ["email", "phone", "title"] as const)
      if ((legacy[key]?.trim() || null) !== person[key])
        replace(key, person[key]);
    replace("paymentTerms", account.paymentTerms);
    replace("isArchived", account.isArchived);
    if (type === "vendor") {
      replace("notes", account.notes);
      replace("address", account.legacyAddress);
      replace("discordId", account.discordId);
    }
    for (const role of ["billing", "shipping"] as const) {
      const address = before.addresses.find((a) =>
        role === "billing"
          ? a.id === account.billingAddressId
          : a.isDefaultShipping,
      );
      if (
        !address &&
        !diff.some(
          (d) => d.area === "address" && d.detail.toLowerCase().includes(role),
        )
      )
        continue;
      for (const [suffix, key] of Object.entries({
        AddressLine1: "line1",
        AddressLine2: "line2",
        City: "city",
        State: "state",
        PostalCode: "postalCode",
        Country: "country",
      })) {
        if (!address && key === "country") continue;
        replace(role + suffix, address ? Reflect.get(address, key) : null);
      }
    }
    if (!Object.keys(patch).length)
      throw new GateError("Requires manual investigation");
    await tx
      .update(table)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(table.id, id));
    const after = await loadForm(tx, type, id);
    if (computeChanges(after).changes.length)
      throw new GateError("Cannot repair without losing data");
    await tx
      .insert(switchAudit)
      .values({
        actor: actor.userId,
        accountId: account.id,
        operation: "repair",
        request: { token, type, id },
        before,
        after,
      });
  });
}
