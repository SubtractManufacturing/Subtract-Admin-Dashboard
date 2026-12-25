import { and, eq } from "drizzle-orm";
import { requireStaff } from "~/lib/auth.server";
import { authorize, type Actor } from "~/lib/authorization/authorize";
import { db } from "~/lib/db";
import { accounts, organizations } from "~/lib/db/schema";
import { isUuid } from "~/lib/organizations/types";

export type VendorActor = Extract<Actor, { kind: "vendor" }>;

export function notFound(headers: Headers): never {
  throw new Response("Not found", { status: 404, headers });
}

// Replace this identity step with active membership resolution before vendor login.
async function simulationIdentity(request: Request) {
  const { actor, headers, userDetails } = await requireStaff(request);
  headers.set("Cache-Control", "private, no-store");
  if (!authorize(actor, "vendor.simulate").allowed) notFound(headers);
  const profile = {
    name: typeof userDetails.name === "string" ? userDetails.name.trim() : "",
    email: userDetails.email,
  };
  return { userId: actor.userId, source: "staff" as const, headers, profile };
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

export async function requireVendorPortal(
  request: Request,
  accountId: string | undefined,
) {
  const { userId, source, headers, profile } =
    await simulationIdentity(request);
  if (!accountId || !isUuid(accountId)) notFound(headers);
  const [vendor] = await activeVendor(accountId);
  if (!vendor) notFound(headers);
  const actor: VendorActor = {
    kind: "vendor",
    vendorAccountId: vendor.id,
    userId,
  };
  return { actor, vendor, source, headers, profile };
}
