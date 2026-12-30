import { getTableName, sql } from "drizzle-orm";
import { runScoped } from "~/lib/db/client";
import { portalRole } from "~/lib/db/schema";
import { portalGrants } from "./grants";
import { requireActiveMembership } from "./memberships.server";

const tables = sql.join(
  portalGrants.map(({ table }) => sql`${"public." + getTableName(table)}`),
  sql`, `,
);

/**
 * Runs `work` as one signed-in person acting for one shop. Every `db` call
 * inside it uses a single transaction on the restricted role, which the row
 * policies in schema.ts limit to that shop.
 *
 * Pass a userId from a verified session. The live membership is checked and
 * locked first, so a revocation either stops this call or waits for it to
 * commit. Keep storage, PDF and network work outside, await everything inside,
 * and do not nest calls. Throws a 403 Response without access.
 */
export function withPortalDatabase<T>(
  userId: string,
  accountId: string,
  work: () => Promise<T>,
): Promise<T> {
  return runScoped(async (tx) => {
    const { type } = await requireActiveMembership(userId, accountId, tx);
    if (type !== "vendor") throw new Response("Forbidden", { status: 403 });
    // `true` limits each setting to this transaction, so the pooled connection
    // returns to its own role with no identity. The timeout stops a stalled
    // caller from holding the membership lock. Policies inflate cost estimates,
    // so JIT would spend seconds compiling small queries.
    await tx.execute(sql`select
      set_config('app.portal_user_id', ${userId}, true),
      set_config('app.portal_account_id', ${accountId}, true),
      set_config('idle_in_transaction_session_timeout', '10000', true),
      set_config('jit', 'off', true),
      set_config('role', ${portalRole.name}, true)`);
    // Superusers, table owners and BYPASSRLS roles skip policies silently.
    const [active] = await tx.execute<{ ok: boolean }>(sql`select
      current_user = ${portalRole.name} and bool_and(row_security_active(name)) as ok
      from unnest(array[${tables}]::text[]) name`);
    if (!active?.ok) throw new Error("Portal row security is not active");
  }, work);
}
