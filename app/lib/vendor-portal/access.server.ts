import { AsyncLocalStorage } from "node:async_hooks";
import { db } from "~/lib/db";
import { eventLogs } from "~/lib/db/schema";
import { withPortalDatabase } from "~/lib/portal/db.server";
import type { Transaction } from "./evidence.server";
import type { VendorActor } from "./gate.server";

const scope = new AsyncLocalStorage<VendorActor>();

// Response headers holding the request's refreshed session cookies. Kept beside
// the actor, never on it, because services save and compare actor fields.
const sessions = new WeakMap<VendorActor, Headers>();

export function keepSession(actor: VendorActor, headers: Headers) {
  sessions.set(actor, headers);
}

/**
 * Used for every way a portal member can lack access, so accounts can't be
 * probed. Losing one shop doesn't sign them out, so a refreshed session is kept.
 * Nothing else is copied: a file response may already have named its file.
 */
export function accessEnded(session?: Headers) {
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "Clear-Site-Data": '"cache"',
  });
  // remix-serve's Headers has no getSetCookie.
  for (const [name, value] of session ?? [])
    if (name.toLowerCase() === "set-cookie") headers.append(name, value);
  return new Response("Access unavailable", { status: 403, headers });
}

/**
 * Runs one short database step as this shop.
 *
 * For a portal member it opens a transaction on the restricted role, which
 * rechecks and locks the live membership first. A revocation is either seen
 * here or waits for this step to commit. Keep storage, PDF and network work
 * outside, and don't nest calls. The staff preview uses the normal connection.
 */
export async function inShop<T>(
  actor: VendorActor,
  work: () => Promise<T>,
): Promise<T> {
  if (actor.source !== "portal") return work();
  try {
    return await withPortalDatabase(actor.userId, actor.vendorAccountId, () =>
      scope.run(actor, async () => await work()),
    );
  } catch (error) {
    if (error instanceof Response && error.status === 403)
      throw accessEnded(sessions.get(actor));
    throw error;
  }
}

/** One atomic change. Everything is committed when this resolves. */
export function changeInShop<T>(
  actor: VendorActor,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return inShop(actor, () => db.transaction(work));
}

/** Stops a portal query from silently using the unrestricted connection. */
export function assertInShop(actor: VendorActor) {
  if (actor.source !== "portal") return;
  const current = scope.getStore();
  if (
    current?.userId !== actor.userId ||
    current.vendorAccountId !== actor.vendorAccountId
  )
    throw new Error("Portal data must be read inside inShop");
}

/** Staff ids reference `users`. A portal member only has a Supabase identity. */
export function actorColumns(actor: VendorActor) {
  return actor.source === "portal"
    ? { userId: null, portalUserId: actor.userId }
    : { userId: actor.userId, portalUserId: null };
}

export function uploader(actor: VendorActor) {
  const { userId, portalUserId } = actorColumns(actor);
  return { uploadedBy: userId, uploadedByPortalUser: portalUserId };
}

type ShopEvent = Pick<
  typeof eventLogs.$inferInsert,
  "eventType" | "eventCategory" | "title" | "description"
>;

/**
 * Records something the shop did in the Order history, kept distinct from staff
 * previewing as the shop. The restricted role may add events but can't read
 * them all back, so nothing is returned.
 */
export async function recordShopEvent(
  tx: Transaction,
  actor: VendorActor,
  orderId: number,
  event: ShopEvent,
  metadata: Record<string, unknown> = {},
) {
  await tx.insert(eventLogs).values({
    ...event,
    ...actorColumns(actor),
    userEmail: actor.email || null,
    entityType: "order",
    entityId: String(orderId),
    metadata: {
      ...metadata,
      vendorAccountId: actor.vendorAccountId,
      source: actor.source,
    },
  });
}
