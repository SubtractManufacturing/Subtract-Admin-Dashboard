import { and, eq, exists, inArray, sql } from "drizzle-orm";
import { db } from "~/lib/db";
import { portalMemberships, users } from "~/lib/db/schema";

export type StaffSignIn = {
  userId: string;
  /** `unfinished`: invited as staff, but never set up a password anywhere. */
  state: "active" | "unfinished";
};

/**
 * The staff side of a sign-in, or null when the portal may treat it as its own.
 * Both sites share one password, so the portal must not become an easier way to
 * set one for staff.
 *
 * Someone who joined the portal before being invited as staff already has a
 * password, so a pending staff invitation does not affect them here. Neither
 * does staff access that was removed.
 */
export async function findStaffSignIn(
  person: { userId: string } | { email: string },
): Promise<StaffSignIn | null> {
  const rows = await db
    .select({
      userId: users.id,
      status: users.status,
      joinedPortal: exists(
        db
          .select({ id: portalMemberships.id })
          .from(portalMemberships)
          .where(eq(portalMemberships.userId, users.id)),
      ).mapWith(Boolean),
    })
    .from(users)
    .where(
      and(
        "userId" in person
          ? eq(users.id, person.userId)
          : sql`lower(${users.email}) = ${person.email.toLowerCase()}`,
        eq(users.isArchived, false),
        inArray(users.status, ["active", "pending"]),
      ),
    );
  const active = rows.find((row) => row.status === "active");
  if (active) return { userId: active.userId, state: "active" };
  const unfinished = rows.find((row) => !row.joinedPortal);
  return unfinished ? { userId: unfinished.userId, state: "unfinished" } : null;
}
