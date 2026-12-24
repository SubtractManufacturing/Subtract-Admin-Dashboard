import { and, eq } from "drizzle-orm";
import { db } from "~/lib/db";
import { orders } from "~/lib/db/schema";
import { shippingDestination } from "~/lib/document-addresses";
import {
  loadAccountRecord,
  type Executor,
} from "~/lib/organizations/accounts.server";
import type { VendorActor } from "./gate.server";

// Ready for shipping is recorded while the order is still in inspection.
// Keep the destination out of board, list and packet projections.
export async function loadShipTo(
  actor: VendorActor,
  orderNumber: string,
  client: Executor = db,
) {
  const rows = await client
    .select({
      customerAccountId: orders.customerAccountId,
      addressSnapshotAt: orders.addressSnapshotAt,
      shippingSnapshot: orders.shippingSnapshot,
    })
    .from(orders)
    .where(
      and(
        eq(orders.orderNumber, orderNumber),
        eq(orders.vendorAccountId, actor.vendorAccountId),
        eq(orders.status, "In_Inspection"),
      ),
    );
  if (rows.length !== 1) return null;
  const [order] = rows;
  const customer = order.customerAccountId
    ? await loadAccountRecord("customer", order.customerAccountId, client)
    : null;
  return shippingDestination(order, customer);
}
