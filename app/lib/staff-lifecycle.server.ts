import { parseArgs } from "node:util";
import type { SupabaseClient, User as AuthUser } from "@supabase/supabase-js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db";
import { users, type User } from "./db/schema";
import { normalizeEmail } from "./email-normalize";
import { createEvent } from "./events";

/** Every identity in the Auth project, including people who are not staff. */
export async function listAuthUsers(admin: SupabaseClient): Promise<AuthUser[]> {
  const found: AuthUser[] = [];
  for (let page = 1; ; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    // The server may cap the page size, so only an empty page is the end.
    if (data.users.length === 0) return found;
    found.push(...data.users);
  }
}

/** The admin API cannot look someone up by email, so this reads the full list. */
export async function findAuthUserByEmail(
  admin: SupabaseClient,
  email: string,
): Promise<AuthUser | null> {
  const wanted = normalizeEmail(email);
  if (!wanted) return null;
  const matches = new Map(
    (await listAuthUsers(admin))
      .filter((user) => normalizeEmail(user.email) === wanted)
      .map((user) => [user.id, user]),
  );
  if (matches.size > 1) throw new Error("More than one sign-in uses this email.");
  return [...matches.values()][0] ?? null;
}

const BOOTSTRAP_ROLES = ["Admin", "Dev"] as const;
export type BootstrapRole = (typeof BOOTSTRAP_ROLES)[number];

export const STAFF_SYNC_USAGE = `Usage:
  npm run sync:users
      Refresh the name and email of existing staff. Grants nothing.
  npm run sync:users -- --bootstrap-staff person@example.com --role Admin|Dev
      Make one existing, confirmed sign-in the first Admin or Dev.
      Refused once an active Admin or Dev exists. Invite everyone else.`;

/** Throws on anything unknown, including the removed --create-missing. */
export function parseStaffSyncArgs(
  args: string[],
): { email: string; role: BootstrapRole } | null {
  const { values } = parseArgs({
    args,
    options: { "bootstrap-staff": { type: "string" }, role: { type: "string" } },
  });
  if (values["bootstrap-staff"] === undefined && values.role === undefined) return null;
  const email = normalizeEmail(values["bootstrap-staff"]);
  const role = BOOTSTRAP_ROLES.find((name) => name === values.role);
  if (!email) throw new Error("--bootstrap-staff needs one email address.");
  if (!role) throw new Error("--role must be Admin or Dev.");
  return { email, role };
}

/**
 * Makes one named person the first Admin or Dev, so a fresh install has
 * someone who can invite. Returns their user ID.
 */
export async function bootstrapStaff(
  admin: SupabaseClient,
  email: string,
  role: BootstrapRole,
): Promise<string> {
  const identity = await findAuthUserByEmail(admin, email);
  if (!identity?.email || !identity.email_confirmed_at)
    throw new Error("No confirmed sign-in uses this email. Create it in Supabase Auth first.");
  const { id, email: authEmail } = identity;

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('staff-bootstrap'))`);
    const [manager] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          inArray(users.role, [...BOOTSTRAP_ROLES]),
          eq(users.status, "active"),
          eq(users.isArchived, false),
        ),
      )
      .limit(1);
    if (manager)
      throw new Error("An active Admin or Dev already exists. Ask them to invite this person.");

    const [saved] = await tx
      .insert(users)
      .values({ id, email: authEmail, name: authUserName(identity), role, status: "active" })
      .onConflictDoUpdate({
        target: users.id,
        set: { role, status: "active", updatedAt: new Date() },
        setWhere: and(eq(users.isArchived, false), inArray(users.status, ["pending", "active"])),
      })
      .returning({ id: users.id });
    if (!saved) throw new Error("This person's staff access was disabled or removed.");

    await createEvent(
      {
        entityType: "user",
        entityId: id,
        eventType: "user.bootstrapped",
        eventCategory: "system",
        title: `First ${role} created: ${authEmail}`,
        description: `An operator made ${authEmail} the first ${role} from the command line`,
        metadata: { targetEmail: authEmail, role },
      },
      tx,
    );
  });
  return id;
}

/** Copies the name and email from Auth onto an existing row. Never creates one. */
export async function refreshStaffRecord(identity: AuthUser): Promise<boolean> {
  const updated = await db
    .update(users)
    .set({
      name: authUserName(identity),
      // Keep the stored email when the identity has none.
      ...(identity.email ? { email: identity.email } : {}),
      updatedAt: new Date(),
    })
    .where(eq(users.id, identity.id))
    .returning({ id: users.id });
  return updated.length > 0;
}

export function authUserName(identity: AuthUser): User["name"] {
  return identity.user_metadata?.name || identity.user_metadata?.full_name || null;
}
