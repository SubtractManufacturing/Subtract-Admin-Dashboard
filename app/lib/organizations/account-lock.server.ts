import { eq, type SQL } from "drizzle-orm";
import type { db } from "../db";
import { accounts, organizations } from "../db/schema";

type Reader = Pick<typeof db, "select">;

/**
 * Lock order for one business: Organization, then its Accounts, then anything
 * hanging off them. Merges lock Organizations before moving an Account between
 * them, so a transaction that locks an Account first can deadlock with one.
 *
 * "share" keeps the Organization as it is. "no key update" is for a transaction
 * that may also edit it. Both leave new orders and contacts unblocked.
 */
type Strength = "share" | "no key update";

export async function lockOrganization(tx: Reader, id: string, strength: Strength) {
  await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, id))
    .for(strength);
}

/**
 * Locks the Organization of the Account matching `account` and returns its id,
 * or null without one. A merge that held the lock may have moved the Account
 * meanwhile, so read or lock the Account next with this Organization id as a
 * condition. Once that matches, the Account cannot move before commit.
 */
export async function lockAccountOrganization(
  tx: Reader,
  account: SQL,
  strength: Strength,
): Promise<string | null> {
  const [organization] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      eq(
        organizations.id,
        tx.select({ id: accounts.organizationId }).from(accounts).where(account),
      ),
    )
    .for(strength);
  return organization?.id ?? null;
}
