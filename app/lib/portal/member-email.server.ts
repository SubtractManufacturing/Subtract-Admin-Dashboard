import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { portalMemberships } from "~/lib/db/schema";

/**
 * The verified email of a portal member, for staff views. Revoked memberships
 * count, so past activity stays attributable. A subquery, because one person
 * can hold several memberships and a join would repeat the row.
 */
export function memberEmail(userId: AnyPgColumn): SQL<string | null> {
  return sql`(select ${portalMemberships.email} from ${portalMemberships}
    where ${portalMemberships.userId} = ${userId}
    order by ${portalMemberships.createdAt} desc limit 1)`;
}
