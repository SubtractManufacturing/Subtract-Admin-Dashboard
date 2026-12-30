import { and, eq } from "drizzle-orm";
import { requireStaff } from "~/lib/auth.server";
import { authorize, type Actor } from "~/lib/authorization/authorize";
import { db } from "~/lib/db";
import { accounts, organizations } from "~/lib/db/schema";
import { isUuid } from "~/lib/organizations/types";
import { requirePortalIdentity } from "~/lib/portal/auth.server";
import { requireActiveMembership } from "~/lib/portal/memberships.server";
import { isPortalRequest } from "~/lib/portal/origin.server";
import { accessEnded, keepSession } from "./access.server";

export type VendorActor = Extract<Actor, { kind: "vendor" }>;

export function notFound(headers: Headers): never {
  throw new Response("Not found", { status: 404, headers });
}

export function activeVendor(
  accountId: string,
  executor: Pick<typeof db, "select"> = db,
) {
  return executor
    .select({ id: accounts.id, name: organizations.name })
    .from(accounts)
    .innerJoin(organizations, eq(accounts.organizationId, organizations.id))
    .where(
      and(
        eq(accounts.id, accountId),
        eq(accounts.type, "vendor"),
        eq(accounts.isArchived, false),
        eq(organizations.isArchived, false),
      ),
    );
}

// Staff site only. A Dev views the shop's pages under their own name.
async function simulateVendor(request: Request, accountId?: string) {
  const { actor, headers, userDetails } = await requireStaff(request);
  headers.set("Cache-Control", "private, no-store");
  if (!authorize(actor, "vendor.simulate").allowed) notFound(headers);
  if (!accountId || !isUuid(accountId)) notFound(headers);
  const [vendor] = await activeVendor(accountId);
  if (!vendor) notFound(headers);
  const name =
    typeof userDetails.name === "string" ? userDetails.name.trim() : "";
  return {
    source: "staff" as const,
    userId: actor.userId,
    profile: { name, email: userDetails.email },
    vendor,
    headers,
  };
}

// Portal host only. The sign-in check also applies the maintenance gate, and
// proves who this is. Access comes from the live
// membership, read again on every request and by every later inShop step.
async function memberVendor(request: Request, accountId?: string) {
  const { userId, email, name, headers, memberships } =
    await requirePortalIdentity(request);
  headers.set("Cache-Control", "private, no-store");
  const membership = await requireActiveMembership(
    userId,
    accountId ?? "",
  ).catch((error) => {
    if (error instanceof Response && error.status === 403) return null;
    throw error;
  });
  if (membership?.type !== "vendor") throw accessEnded(headers);
  return {
    source: "portal" as const,
    userId,
    // Only whether there is another account, never which ones.
    profile: { name, email, canSwitchAccount: memberships.length > 1 },
    vendor: { id: membership.accountId, name: membership.name },
    headers,
  };
}

/** Every /v loader and action starts here. The host decides which sign-in counts. */
export async function requireVendorPortal(
  request: Request,
  accountId: string | undefined,
) {
  const { source, userId, profile, vendor, headers } = isPortalRequest(request)
    ? await memberVendor(request, accountId)
    : await simulateVendor(request, accountId);
  const actor: VendorActor = {
    kind: "vendor",
    source,
    userId,
    email: profile.email,
    vendorAccountId: vendor.id,
  };
  keepSession(actor, headers);
  return { actor, vendor, source, headers, profile };
}
