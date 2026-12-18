import { sql } from "drizzle-orm";
import type { db } from "../db";
import { baseline, identity, type Names } from "./transfer-format.server";
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type Party = Names & {
  key: string;
  created: string;
  updated: string;
  other: string;
  aliases: string;
  archived: boolean;
};
export function partyContent(r: Party, legacy = false) {
  return identity(r.created, r.other, legacy ? undefined : r.aliases);
}
export function partyHash(r: Party, legacy = false) {
  return baseline(partyContent(r, legacy), r.updated, r);
}
export async function parties(
  tx: Tx,
  type: "customer" | "vendor",
  id?: number,
) {
  // Match the historical encrypted snapshot's exact PostgreSQL representation.
  const table = type === "customer" ? sql`customers` : sql`vendors`;
  const aliases =
    type === "customer"
      ? sql`(select jsonb_agg(a.email order by a.email) from customer_email_aliases a where a.customer_id=t.id)`
      : sql`null::jsonb`;
  return Array.from(
    await tx.execute<Party>(sql`
 select ${type}::text || ':' || t.id as key, t.created_at::text as created,t.updated_at::text as updated,
 t.is_archived as archived, t.display_name as "displayName",t.company_name as "companyName",t.contact_name as "contactName",
 encode(sha256(convert_to((to_jsonb(t)-array['display_name','company_name','contact_name','updated_at'])::text,'UTF8')),'hex') as other,
 encode(sha256(convert_to(coalesce(${aliases}::text,'[]'),'UTF8')),'hex') as aliases
 from ${table} t ${id === undefined ? sql`` : sql`where t.id=${id}`} order by t.id`),
  );
}
