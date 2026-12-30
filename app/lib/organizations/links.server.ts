import { and, eq } from "drizzle-orm";
import { switchAudit } from "./audit.server";
import { accounts, orders, parts, quotes } from "../db/schema";
import type { Tx } from "./snapshot.server";
import { writeStage } from "./write-stage.server";

export async function legacyIdFor(
  tx: Tx,
  type: "customer" | "vendor",
  id: string,
) {
  const column =
    type === "customer" ? accounts.legacyCustomerId : accounts.legacyVendorId;
  const [row] = await tx
    .select({ legacyId: column })
    .from(accounts)
    .where(and(eq(accounts.type, type), eq(accounts.id, id)));
  if (!row?.legacyId) throw new Error("Unknown legacy " + type + " account");
  return row.legacyId;
}

/**
 * Lock a customer account before writing rows that point at it. The insert's
 * foreign key takes a weaker lock and copying the addresses then asks for this
 * one, so two writes for one customer would deadlock.
 */
export async function lockCustomerAccount(tx: Tx, id: string) {
  await tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, id)).for("update");
}

type Links = {
  customerAccountId?: string | null;
  vendorAccountId?: string | null;
};

// Never synthesize a null for an omitted field on a partial update.
async function legacyLinks(tx: Tx, request: Links) {
  const out: { customerId?: number | null; vendorId?: number | null } = {};

  const { customerAccountId, vendorAccountId } = request;
  if (customerAccountId !== undefined)
    out.customerId =
      customerAccountId === null
        ? null
        : await legacyIdFor(tx, "customer", customerAccountId);
  if (vendorAccountId !== undefined)
    out.vendorId =
      vendorAccountId === null
        ? null
        : await legacyIdFor(tx, "vendor", vendorAccountId);
  return out;
}

export async function entityReference(tx: Tx, type: string, id: string) {
  if ((type !== "customer" && type !== "vendor") || /^\d+$/.test(id)) return id;
  return (await writeStage(tx)) === "switch"
    ? String(await legacyIdFor(tx, type, id))
    : id;
}

export async function externalCustomer(tx: Tx, id: string) {
  return (await writeStage(tx)) === "switch"
    ? { customerId: await legacyIdFor(tx, "customer", id) }
    : { customerAccountId: id };
}

type Linked = Links & {
  id: string | number;
  customerId: number | null;
  vendorId?: number | null;
};
function references(row: Linked) {
  const { id, customerId, vendorId, customerAccountId, vendorAccountId } = row;
  return { id, customerId, vendorId, customerAccountId, vendorAccountId };
}

export async function saveLinks<T extends Linked>(
  tx: Tx,
  entity: "quotes" | "orders" | "parts",
  id: string | number | null,
  input: Links,
  write: (legacy: Awaited<ReturnType<typeof legacyLinks>>) => Promise<T[]>,
) {
  const request = {
    customerAccountId: input.customerAccountId,
    vendorAccountId: input.vendorAccountId,
  };
  if ((await writeStage(tx)) !== "switch") {
    if (entity === "parts" || (id !== null && request.customerAccountId === undefined)) return write({});
    const table = entity === "orders" ? orders : quotes;
    const [previous] = id === null ? [] : await tx.select({ customer: table.customerAccountId })
      .from(table).where(eq(table.id, Number(id))).for("update");
    if (request.customerAccountId && request.customerAccountId !== previous?.customer)
      await lockCustomerAccount(tx, request.customerAccountId);
    const result = await write({});
    const row = result[0];
    if (row && (!previous || previous.customer !== row.customerAccountId)) {
      const { initializeTransactionAddresses } = await import("../transaction-addresses.server");
      const source = entity === "orders" && id === null && "sourceQuoteId" in row && typeof row.sourceQuoteId === "number"
        ? row.sourceQuoteId : undefined;
      await initializeTransactionAddresses(entity === "orders" ? "order" : "quote", Number(row.id), tx, source);
      const [saved] = await tx.select().from(table).where(eq(table.id, Number(row.id)));
      Object.assign(row, saved);
    }
    return result;
  }
  const legacy = await legacyLinks(tx, request);
  let previous: Linked | undefined;
  if (id !== null) {
    if (entity === "parts")
      [previous] = await tx
        .select()
        .from(parts)
        .where(eq(parts.id, String(id)))
        .for("update");
    else {
      const table = entity === "orders" ? orders : quotes;
      [previous] = await tx
        .select()
        .from(table)
        .where(eq(table.id, Number(id)))
        .for("update");
    }
    if (!previous) throw new Error("Missing record for account change");
  }
  const result = await write(legacy);
  const row = result[0];
  if (result.length !== 1 || (id !== null && row.id !== id))
    throw new Error("Unexpected account link write");
  const before = previous ? references(previous) : {};
  const after = references(row);
  for (const role of ["customer", "vendor"] as const) {
    if (entity === "parts" && role === "vendor") continue;
    const key = role === "customer" ? "customerAccountId" : "vendorAccountId";
    const column = role === "customer" ? "customerId" : "vendorId";
    const expected =
      request[key] === undefined ? (previous?.[key] ?? null) : request[key];
    if (
      row[key] !== expected ||
      row[column] !== (expected ? await legacyIdFor(tx, role, expected) : null)
    )
      throw new Error("Unexpected " + role + " link");
    if (previous?.[key] === expected) continue;
    for (const accountId of new Set([previous?.[key], expected])) {
      if (accountId)
        await tx
          .insert(switchAudit)
          .values({
            actor: entity,
            accountId,
            operation: "link." + role,
            request,
            before,
            after,
          });
    }
  }
  return result;
}
