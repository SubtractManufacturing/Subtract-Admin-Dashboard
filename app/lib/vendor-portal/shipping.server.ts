import { and, eq } from "drizzle-orm";
import { db } from "~/lib/db";
import { orders, portalShipments } from "~/lib/db/schema";
import { shippingDestination } from "~/lib/document-addresses";
import {
  loadAccountRecord,
  type Executor,
} from "~/lib/organizations/accounts.server";
import { assertInShop, inShop } from "./access.server";
import type { VendorActor } from "./gate.server";

// Ready for shipping is recorded while the order is still in inspection.
// Keep the destination out of board, list and packet projections. The
// restricted role can't read addresses from orders at all: its view holds only
// the shop's own jobs at this stage, and is empty on the staff connection.
export async function shippingOrder(
  actor: VendorActor,
  orderNumber: string,
  client: Executor = db,
) {
  assertInShop(actor);
  const rows = await (actor.source === "portal"
    ? client
        .select({
          customerAccountId: portalShipments.customerAccountId,
          addressSnapshotAt: portalShipments.addressSnapshotAt,
          shippingSnapshot: portalShipments.shippingSnapshot,
        })
        .from(portalShipments)
        .where(eq(portalShipments.orderNumber, orderNumber))
    : client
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
        ));
  return rows.length === 1 ? rows[0] : null;
}

/** Call outside inShop. Shops can't read customer records, so the recipient
 * comes from the normal connection once the shop's own order is confirmed.
 * Only the destination may leave the server. */
export async function loadShipTo(actor: VendorActor, orderNumber: string) {
  const order = await inShop(actor, () => shippingOrder(actor, orderNumber));
  if (!order) return null;
  const customer = order.customerAccountId
    ? await loadAccountRecord("customer", order.customerAccountId)
    : null;
  return { order, destination: shippingDestination(order, customer) };
}
