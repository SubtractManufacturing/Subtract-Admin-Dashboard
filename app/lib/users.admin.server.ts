import { and, eq, or, sql } from "drizzle-orm";
import { db } from "./db";
import { users, type User } from "./db/schema";
import { createEvent } from "./events";
import { authUserName, findAuthUserByEmail } from "./staff-lifecycle.server";
import { createAdminClient } from "./supabase.admin.server";
import { getUserById, type UserEventContext } from "./users";

/** What an Admin must confirm before this person becomes staff. */
export type InviteConfirmation = {
  userId: string;
  /** They already have a password, so access starts without an invitation. */
  hasSignIn: boolean;
  wasStaff: boolean;
  role: User["role"];
};

export type InviteOutcome =
  | { kind: "invited" }
  | { kind: "granted" }
  | { kind: "confirm"; confirmation: InviteConfirmation };

const RECORD_CHANGED = "This person's staff record just changed. Reload the page and try again.";

function actorFields(ctx: UserEventContext) {
  return {
    userId: ctx.userId,
    userEmail: ctx.userEmail,
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  };
}

/**
 * Invites someone to the staff site. The Auth project can also hold vendor and
 * customer sign-ins, and Supabase refuses to invite those again. For them, and
 * for removed staff, this changes nothing and asks for confirmation. Call again
 * with the confirmed user ID to go ahead.
 */
export async function inviteUser(
  email: string,
  redirectTo: string,
  ctx: UserEventContext,
  confirmedUserId?: string,
): Promise<InviteOutcome> {
  const identity = await findAuthUserByEmail(createAdminClient(), email);
  const record = identity ? await getUserById(identity.id) : undefined;
  if (record && !record.isArchived) {
    if (record.status === "active") throw new Error("This person is already staff.");
    if (record.status === "disabled")
      throw new Error("This person's staff access is disabled. Re-enable it on their staff page.");
  }

  const hasSignIn = Boolean(identity?.email_confirmed_at);
  const wasStaff = record?.isArchived ?? false;
  if (identity && (hasSignIn || wasStaff) && confirmedUserId !== identity.id) {
    // Removed staff start again as User. A pending person keeps their role.
    const role = record && !wasStaff ? record.role : "User";
    return {
      kind: "confirm",
      confirmation: { userId: identity.id, hasSignIn, wasStaff, role },
    };
  }

  if (identity && hasSignIn) {
    await grantStaff({ id: identity.id, email, name: authUserName(identity) }, ctx);
    return { kind: "granted" };
  }
  await sendInvite(email, redirectTo, ctx, wasStaff);
  return { kind: "invited" };
}

/** Adds staff access to an existing sign-in. The sign-in itself is not changed. */
async function grantStaff(
  person: { id: string; email: string; name: string | null },
  ctx: UserEventContext,
) {
  await db.transaction(async (tx) => {
    const [saved] = await tx
      .insert(users)
      .values({ ...person, role: "User", status: "active" })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          email: person.email,
          role: sql`CASE WHEN ${users.isArchived} THEN 'User'::user_role ELSE ${users.role} END`,
          status: "active",
          isArchived: false,
          updatedAt: new Date(),
        },
        setWhere: or(eq(users.isArchived, true), eq(users.status, "pending")),
      })
      .returning({ role: users.role });
    if (!saved) throw new Error(RECORD_CHANGED);

    await createEvent(
      {
        entityType: "user",
        entityId: person.id,
        eventType: "user.staff_granted",
        eventCategory: "system",
        title: `Staff access granted: ${person.email}`,
        description: `${ctx.userEmail} gave staff access to the existing sign-in ${person.email}`,
        metadata: { targetEmail: person.email, role: saved.role },
        ...actorFields(ctx),
      },
      tx,
    );
  });
}

async function sendInvite(
  email: string,
  redirectTo: string,
  ctx: UserEventContext,
  reactivate: boolean,
) {
  const { data, error } = await createAdminClient().auth.admin.inviteUserByEmail(email, {
    redirectTo,
  });
  if (error) {
    if (error.status === 429 || error.message?.toLowerCase().includes("rate")) {
      throw new Error("Too many invites sent. Please wait before trying again.");
    }
    // They confirmed a sign-in after we looked. The next try asks to confirm.
    if (error.code === "email_exists") throw new Error(RECORD_CHANGED);
    throw new Error(`Invite failed: ${error.message}`);
  }
  const authUser = data.user;
  if (!authUser) throw new Error("Invite failed: user was not returned");

  // The staff gate refuses anyone without a users row, so the row must be
  // saved. Retry once for transient errors. Never delete the Auth user on
  // failure, because it may not be new. Inviting again repairs the row.
  const save = () => savePendingStaff(authUser.id, email, ctx, reactivate);
  let saved: boolean;
  try {
    saved = await save();
  } catch (firstError) {
    console.error("inviteUser: could not save pending user, retrying:", firstError);
    try {
      saved = await save();
    } catch (saveError) {
      console.error("inviteUser: could not save pending user:", saveError, {
        authUserId: authUser.id,
      });
      throw new Error(
        "Invite email was sent but the user could not be saved. Please invite the user again.",
        { cause: saveError },
      );
    }
  }
  if (!saved) throw new Error(RECORD_CHANGED);
}

/** Returns false, changing nothing, if the person is no longer awaiting an invite. */
async function savePendingStaff(
  id: string,
  email: string,
  ctx: UserEventContext,
  reactivate: boolean,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx
      .insert(users)
      .values({ id, email, role: "User", status: "pending" })
      .onConflictDoNothing();
    if (reactivate) {
      await tx
        .update(users)
        .set({ email, role: "User", status: "pending", isArchived: false, updatedAt: new Date() })
        .where(and(eq(users.id, id), eq(users.isArchived, true)));
    }
    const [row] = await tx
      .select({ status: users.status, isArchived: users.isArchived })
      .from(users)
      .where(eq(users.id, id));
    if (!row || row.isArchived || row.status !== "pending") return false;

    await createEvent(
      {
        entityType: "user",
        entityId: id,
        eventType: "user.invited",
        eventCategory: "system",
        title: `User invited: ${email}`,
        description: `${ctx.userEmail} invited ${email}`,
        metadata: { invitedEmail: email },
        ...actorFields(ctx),
      },
      tx,
    );
    return true;
  });
}

/**
 * Lifts a disable. Someone who never confirmed their sign-in goes back to
 * pending, so this cannot stand in for accepting the invitation.
 */
export async function enableUser(targetUserId: string, ctx: UserEventContext) {
  const { data, error } = await createAdminClient().auth.admin.getUserById(targetUserId);
  if (error?.code === "user_not_found")
    throw new Error("This person no longer has a sign-in. Remove them, then invite them again.");
  if (error || !data.user) throw new Error("Could not check this person's sign-in. Try again.");
  const status = data.user.email_confirmed_at ? "active" : "pending";

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(users)
      .set({ status, updatedAt: new Date() })
      .where(
        and(
          eq(users.id, targetUserId),
          eq(users.status, "disabled"),
          eq(users.isArchived, false),
        ),
      )
      .returning();
    if (!updated) throw new Error(RECORD_CHANGED);

    await createEvent(
      {
        entityType: "user",
        entityId: targetUserId,
        eventType: "user.enabled",
        eventCategory: "system",
        title: `User re-enabled: ${updated.email}`,
        description:
          status === "active"
            ? `${ctx.userEmail} re-enabled ${updated.email}`
            : `${ctx.userEmail} re-enabled ${updated.email}, who still has to accept an invitation`,
        metadata: { targetEmail: updated.email, status },
        ...actorFields(ctx),
      },
      tx,
    );
    return updated;
  });
}

/**
 * Ends staff access and keeps everything else. The sign-in may also belong to a
 * vendor or customer, so it is never deleted.
 */
export async function removeStaff(targetUserId: string, ctx: UserEventContext) {
  return db.transaction(async (tx) => {
    const [removed] = await tx
      .update(users)
      .set({ isArchived: true, status: "disabled", updatedAt: new Date() })
      .where(and(eq(users.id, targetUserId), eq(users.isArchived, false)))
      .returning();
    if (!removed) throw new Error("User not found");

    await createEvent(
      {
        entityType: "user",
        entityId: targetUserId,
        eventType: "user.staff_removed",
        eventCategory: "system",
        title: `Staff access removed: ${removed.email}`,
        description: `${ctx.userEmail} removed staff access from ${removed.email}`,
        metadata: { targetEmail: removed.email, targetRole: removed.role },
        ...actorFields(ctx),
      },
      tx,
    );
    return removed;
  });
}
