import { createHash, randomBytes } from "node:crypto";
import { and, asc, count, desc, eq, exists, gt, ilike, inArray, isNotNull, isNull, notExists, notInArray, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "~/lib/db";
import {
  accounts,
  jobReservations,
  orders,
  organizations,
  portalAccessChanges,
  portalInvitations,
  portalMemberships,
  type AccountType,
} from "~/lib/db/schema";
import { normalizeEmail } from "~/lib/email-normalize";
import { lockAccountOrganization } from "~/lib/organizations/account-lock.server";
import { isUuid } from "~/lib/organizations/types";
import {
  assertPortalEmailReady,
  escapeMarkdown,
  PortalEmailError,
  sendPortalEmail,
} from "./email.server";
import { portalLink } from "./origin.server";
import { portalProblem } from "./readiness.server";

export type PortalMembership = {
  accountId: string;
  name: string;
  type: AccountType;
};
export type StaffIdentity = { userId: string; email: string };

type Reader = Pick<typeof db, "select">;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Change = typeof portalAccessChanges.$inferInsert;

const INVITE_DAYS = 7;
// One plain address: nothing that could add a recipient to the To header.
const ADDRESS = /^[^\s@<>,;:"\\]+@[^\s@<>,;:"\\]+\.[^\s@<>,;:"\\]+$/;

/** A refusal whose message is safe to show to staff. */
export class PortalAccessError extends Error {}

/** A merge moved the Account to another Organization while this waited for it. */
class AccountMovedError extends PortalAccessError {
  constructor() {
    super("This account was just merged into another business. Reload and try again.");
  }
}

// ---------------------------------------------------------------------------
// Portal requests
// ---------------------------------------------------------------------------

const membership = {
  accountId: accounts.id,
  name: organizations.name,
  type: accounts.type,
};

/** An Account that portal users can currently use. */
const liveAccount = and(
  eq(accounts.isArchived, false),
  isNull(accounts.portalSuspendedAt),
  eq(organizations.isArchived, false),
);

function activeMemberships(executor: Reader, userId: string, account?: SQL) {
  return executor
    .select(membership)
    .from(accounts)
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .innerJoin(portalMemberships, eq(portalMemberships.accountId, accounts.id))
    .where(
      and(
        eq(portalMemberships.userId, userId),
        isNull(portalMemberships.revokedAt),
        account,
        liveAccount,
      ),
    );
}

export async function listPortalMemberships(
  userId: string,
): Promise<PortalMembership[]> {
  return activeMemberships(db, userId).orderBy(
    asc(organizations.name),
    asc(accounts.type),
  );
}

/**
 * The live membership, or the same 403 for every reason it cannot be used.
 *
 * Pass the transaction that will write. The rows are then locked until it ends,
 * so a revocation either happens first and is seen here, or waits for the write.
 */
export async function requireActiveMembership(
  userId: string,
  accountId: string,
  executor?: Reader,
): Promise<PortalMembership> {
  if (userId && isUuid(accountId)) {
    const [row] = executor
      ? await lockMembership(executor, userId, accountId)
      : await activeMemberships(db, userId, eq(accounts.id, accountId));
    if (row) return row;
  }
  throw new Response("Forbidden", { status: 403 });
}

/**
 * Organization, account, membership: the same order as merges, staff edits and
 * {@link lockAccount}. An account that a merge moved while this waited does not
 * match, and is refused for this one request.
 */
async function lockMembership(tx: Reader, userId: string, accountId: string) {
  const organizationId = await lockAccountOrganization(
    tx,
    eq(accounts.id, accountId),
    "share",
  );
  if (!organizationId) return [];
  return activeMemberships(
    tx,
    userId,
    and(eq(accounts.id, accountId), eq(accounts.organizationId, organizationId)),
  ).for("share", { of: [accounts, portalMemberships] });
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

const openInvitation = and(
  isNull(portalInvitations.acceptedAt),
  isNull(portalInvitations.canceledAt),
);

function findInvite(executor: Reader, token: string) {
  return executor
    .select({
      ...membership,
      id: portalInvitations.id,
      email: portalInvitations.email,
      expiresAt: portalInvitations.expiresAt,
    })
    .from(portalInvitations)
    .innerJoin(accounts, eq(accounts.id, portalInvitations.accountId))
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .where(
      and(
        eq(portalInvitations.tokenHash, hashToken(token)),
        openInvitation,
        liveAccount,
      ),
    );
}

/** What an invitation offers, or null if it cannot be accepted now. */
export async function getPortalInvite(
  token: string,
): Promise<(PortalMembership & { email: string }) | null> {
  const [invite] = await findInvite(db, token);
  if (!invite || invite.expiresAt <= new Date()) return null;
  const { accountId, name, type, email } = invite;
  return { accountId, name, type, email };
}

/** Whether an address has an invitation that can be accepted now. */
export async function hasPortalInvite(email: string): Promise<boolean> {
  const [invite] = await db
    .select({ id: portalInvitations.id })
    .from(portalInvitations)
    .innerJoin(accounts, eq(accounts.id, portalInvitations.accountId))
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .where(
      and(
        eq(portalInvitations.email, email),
        openInvitation,
        gt(portalInvitations.expiresAt, new Date()),
        liveAccount,
      ),
    )
    .limit(1);
  return !!invite;
}

/**
 * Exchanges an invitation for a membership, once. The caller must have verified
 * that `identity` owns its email. Throws a 410 if the link is not usable and a
 * 403 if it belongs to someone else.
 */
export async function acceptPortalInvite(
  token: string,
  identity: { userId: string; email: string },
): Promise<PortalMembership> {
  const accept = () => acceptOnce(token, identity);
  // The link still works for a moved account. Retry in a new transaction, so no
  // lock on the old Organization is held while waiting for the new one.
  return accept().catch((error) => {
    if (error instanceof AccountMovedError) return accept();
    throw error;
  });
}

function acceptOnce(token: string, identity: { userId: string; email: string }) {
  return db.transaction(async (tx) => {
    const gone = () =>
      new Response("This invitation is no longer valid.", { status: 410 });
    const [found] = await findInvite(tx, token);
    if (!found) throw gone();
    await lockAccount(tx, found.accountId);
    // Read again: it may have been used, canceled or suspended before the lock.
    const [invite] = await findInvite(tx, token);
    const now = new Date();
    if (!invite || invite.expiresAt <= now) throw gone();
    if (!identity.userId || normalizeEmail(identity.email) !== invite.email) {
      throw new Response("This invitation is for a different email address.", {
        status: 403,
      });
    }
    const { accountId, name, type, email } = invite;
    await tx
      .update(portalInvitations)
      .set({ acceptedAt: now })
      .where(eq(portalInvitations.id, invite.id));
    await tx
      .insert(portalMemberships)
      .values({ userId: identity.userId, accountId, email })
      .onConflictDoNothing();
    await record(tx, {
      accountId,
      action: "accepted",
      actorId: identity.userId,
      actorEmail: email,
      email,
    });
    return { accountId, name, type };
  });
}

// ---------------------------------------------------------------------------
// Staff changes. Callers must authorize the administrator first.
// ---------------------------------------------------------------------------

async function lockAccount(tx: Tx, accountId: string) {
  const organizationId = await lockAccountOrganization(
    tx,
    eq(accounts.id, accountId),
    "share",
  );
  if (!organizationId) throw new PortalAccessError("This account no longer exists.");
  // Conflicts with the FOR SHARE above without blocking new orders.
  const [account] = await tx
    .select({
      ...membership,
      isArchived: accounts.isArchived,
      organizationArchived: organizations.isArchived,
      suspendedAt: accounts.portalSuspendedAt,
    })
    .from(accounts)
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .where(and(eq(accounts.id, accountId), eq(accounts.organizationId, organizationId)))
    .for("no key update", { of: accounts });
  if (!account) throw new AccountMovedError();
  return account;
}

async function record(tx: Tx, change: Change) {
  await tx.insert(portalAccessChanges).values(change);
}

function by(actor: StaffIdentity) {
  return { actorId: actor.userId, actorEmail: actor.email };
}

/** Sends a new link and replaces any open invitation for the same person. */
async function issueInvite(
  actor: StaffIdentity,
  accountId: string,
  email: string,
  replaces?: string,
) {
  // Find configuration problems before replacing a link that still works.
  const token = randomBytes(32).toString("base64url");
  let link: string;
  try {
    link = portalLink("/portal/invite", token);
  } catch (error) {
    throw new PortalAccessError((error as Error).message);
  }
  const problem = await portalProblem();
  if (problem) throw new PortalAccessError(`${problem} Then restart the app.`);
  await assertPortalEmailReady(email);

  const { id, name } = await db.transaction(async (tx) => {
    const account = await lockAccount(tx, accountId);
    if (account.isArchived || account.organizationArchived) {
      throw new PortalAccessError("This account is archived.");
    }
    if (account.suspendedAt) {
      throw new PortalAccessError("Restore portal access before inviting anyone.");
    }
    const [member] = await tx
      .select({ id: portalMemberships.id })
      .from(portalMemberships)
      .where(
        and(
          eq(portalMemberships.accountId, accountId),
          eq(portalMemberships.email, email),
          isNull(portalMemberships.revokedAt),
        ),
      );
    if (member) {
      throw new PortalAccessError(`${email} already has access to this account.`);
    }
    const now = new Date();
    const canceled = await tx
      .update(portalInvitations)
      .set({ canceledAt: now })
      .where(
        and(
          eq(portalInvitations.accountId, accountId),
          eq(portalInvitations.email, email),
          openInvitation,
        ),
      )
      .returning({ id: portalInvitations.id });
    if (replaces && !canceled.some((row) => row.id === replaces)) {
      throw new PortalAccessError("This invitation is no longer open.");
    }
    const [invite] = await tx
      .insert(portalInvitations)
      .values({
        accountId,
        email,
        tokenHash: hashToken(token),
        expiresAt: new Date(now.getTime() + INVITE_DAYS * 86_400_000),
      })
      .returning({ id: portalInvitations.id });
    await record(tx, {
      accountId,
      action: canceled.length ? "reissued" : "invited",
      ...by(actor),
      email,
    });
    return { id: invite.id, name: account.name };
  });

  try {
    await sendPortalEmail({
      to: email,
      subject: `${name} invited you to the Subtract portal`,
      body: [
        `You have been invited to use the Subtract Manufacturing portal for **${escapeMarkdown(name)}**.`,
        `[Accept invitation](${link})`,
        `This link works once and expires in ${INVITE_DAYS} days. It is only for ${escapeMarkdown(email)}. If you did not expect it, you can ignore this email.`,
      ].join("\n\n"),
    });
  } catch (error) {
    // Provider errors can quote the message, which contains the link.
    console.error("Could not send portal invitation", id);
    throw new PortalAccessError(
      error instanceof PortalEmailError
        ? error.message
        : "The invitation was saved, but we could not confirm the email was sent. Reissue it to try again.",
    );
  }
  await db
    .update(portalInvitations)
    .set({ sentAt: new Date() })
    .where(eq(portalInvitations.id, id));
}

export async function invitePortalUser(
  actor: StaffIdentity,
  accountId: string,
  input: string,
) {
  const email = normalizeEmail(input);
  if (!email || email.length > 320 || !ADDRESS.test(email)) {
    throw new PortalAccessError("Enter a valid email address.");
  }
  await issueInvite(actor, accountId, email);
  return email;
}

export async function reissuePortalInvite(
  actor: StaffIdentity,
  accountId: string,
  invitationId: string,
) {
  const [invite] = await db
    .select({ email: portalInvitations.email })
    .from(portalInvitations)
    .where(
      and(
        eq(portalInvitations.id, invitationId),
        eq(portalInvitations.accountId, accountId),
        openInvitation,
      ),
    );
  if (!invite) throw new PortalAccessError("This invitation is no longer open.");
  await issueInvite(actor, accountId, invite.email, invitationId);
}

export async function cancelPortalInvite(
  actor: StaffIdentity,
  accountId: string,
  invitationId: string,
) {
  await db.transaction(async (tx) => {
    await lockAccount(tx, accountId);
    const [invite] = await tx
      .update(portalInvitations)
      .set({ canceledAt: new Date() })
      .where(
        and(
          eq(portalInvitations.id, invitationId),
          eq(portalInvitations.accountId, accountId),
          openInvitation,
        ),
      )
      .returning({ email: portalInvitations.email });
    if (!invite) throw new PortalAccessError("This invitation is no longer open.");
    await record(tx, {
      accountId,
      action: "canceled",
      ...by(actor),
      email: invite.email,
    });
  });
}

export async function revokePortalMembership(
  actor: StaffIdentity,
  accountId: string,
  membershipId: string,
) {
  await db.transaction(async (tx) => {
    const { type } = await lockAccount(tx, accountId);
    const now = new Date();
    const [member] = await tx
      .update(portalMemberships)
      .set({ revokedAt: now })
      .where(
        and(
          eq(portalMemberships.id, membershipId),
          eq(portalMemberships.accountId, accountId),
          isNull(portalMemberships.revokedAt),
        ),
      )
      .returning({ email: portalMemberships.email });
    if (!member) throw new PortalAccessError("This person no longer has access.");
    // An older open invitation must not let them back in.
    await tx
      .update(portalInvitations)
      .set({ canceledAt: now })
      .where(
        and(
          eq(portalInvitations.accountId, accountId),
          eq(portalInvitations.email, member.email),
          openInvitation,
        ),
      );
    await record(tx, {
      accountId,
      action: "revoked",
      ...by(actor),
      email: member.email,
      openOrders: await openOrderNumbers(tx, accountId, type),
    });
  });
}

export async function setPortalSuspended(
  actor: StaffIdentity,
  accountId: string,
  suspended: boolean,
) {
  await db.transaction(async (tx) => {
    const account = await lockAccount(tx, accountId);
    if (!!account.suspendedAt === suspended) return;
    await tx
      .update(accounts)
      .set({ portalSuspendedAt: suspended ? new Date() : null })
      .where(eq(accounts.id, accountId));
    await record(tx, {
      accountId,
      action: suspended ? "suspended" : "restored",
      ...by(actor),
      openOrders: suspended
        ? await openOrderNumbers(tx, accountId, account.type)
        : null,
    });
  });
}

/**
 * Ends portal access to an Account whose archived state a merge changes, and
 * records it if anyone is affected. An Account folded into another loses its
 * members, and an archived one coming back into use must not bring them back.
 * Memberships and history stay, and only staff can restore access.
 */
export async function suspendForMerge(
  tx: Tx,
  actor: StaffIdentity,
  accountId: string,
) {
  const [suspended] = await tx
    .update(accounts)
    .set({ portalSuspendedAt: new Date() })
    .where(
      and(
        eq(accounts.id, accountId),
        isNull(accounts.portalSuspendedAt),
        hasPortalPeople(tx),
      ),
    )
    .returning({ id: accounts.id });
  if (suspended) {
    await record(tx, { accountId, action: "suspended", ...by(actor) });
  }
}

// ---------------------------------------------------------------------------
// Admin pages
// ---------------------------------------------------------------------------

/** Unfinished orders, including board jobs a shop has claimed. */
async function openOrderNumbers(
  executor: Reader,
  accountId: string,
  type: AccountType,
) {
  const unfinished = notInArray(orders.status, [
    "Shipped",
    "Delivered",
    "Completed",
    "Cancelled",
    "Archived",
  ]);
  const account =
    type === "vendor" ? orders.vendorAccountId : orders.customerAccountId;
  const rows = await executor
    .select({ orderNumber: orders.orderNumber })
    .from(orders)
    .where(and(eq(account, accountId), unfinished));
  if (type === "vendor") {
    rows.push(
      ...(await executor
        .select({ orderNumber: orders.orderNumber })
        .from(jobReservations)
        .innerJoin(orders, eq(orders.id, jobReservations.orderId))
        .where(and(eq(jobReservations.vendorAccountId, accountId), unfinished))),
    );
  }
  return [...new Set(rows.map((row) => row.orderNumber))].sort();
}

/** How many people and usable invitations each Account has, without naming them. */
export async function countPortalAccess(accountIds: string[]) {
  if (!accountIds.length) return [];
  const [members, invitations] = await Promise.all([
    db
      .select({ accountId: portalMemberships.accountId, count: count() })
      .from(portalMemberships)
      .where(and(inArray(portalMemberships.accountId, accountIds), isNull(portalMemberships.revokedAt)))
      .groupBy(portalMemberships.accountId),
    db
      .select({ accountId: portalInvitations.accountId, count: count() })
      .from(portalInvitations)
      .where(
        and(
          inArray(portalInvitations.accountId, accountIds),
          openInvitation,
          gt(portalInvitations.expiresAt, new Date()),
        ),
      )
      .groupBy(portalInvitations.accountId),
  ]);
  const of = (rows: typeof members, accountId: string) =>
    rows.find((row) => row.accountId === accountId)?.count ?? 0;
  return accountIds
    .map((accountId) => ({
      accountId,
      people: of(members, accountId),
      invitations: of(invitations, accountId),
    }))
    .filter((row) => row.people + row.invitations > 0);
}

/** The Account in the outer query has a member or an open invitation. */
function hasPortalPeople(executor: Reader, email?: string) {
  return or(
    exists(
      executor
        .select({ id: portalMemberships.id })
        .from(portalMemberships)
        .where(
          and(
            eq(portalMemberships.accountId, accounts.id),
            isNull(portalMemberships.revokedAt),
            email ? ilike(portalMemberships.email, email) : undefined,
          ),
        ),
    ),
    exists(
      executor
        .select({ id: portalInvitations.id })
        .from(portalInvitations)
        .where(
          and(
            eq(portalInvitations.accountId, accounts.id),
            openInvitation,
            email ? ilike(portalInvitations.email, email) : undefined,
          ),
        ),
    ),
  );
}

const LIST_LIMIT = 100;

/** Matches the search text literally, anywhere in the value. */
function contains(search: string) {
  return `%${search.replace(/[\\%_]/g, "\\$&")}%`;
}

/** Accounts already using the portal, or any active Account matching a search. */
export async function listPortalAccounts(search = "") {
  const pattern = contains(search);
  const rows = await db
    .select({ ...membership, suspendedAt: accounts.portalSuspendedAt })
    .from(accounts)
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .where(
      and(
        eq(accounts.isArchived, false),
        eq(organizations.isArchived, false),
        search
          ? or(ilike(organizations.name, pattern), hasPortalPeople(db, pattern))
          : or(isNotNull(accounts.portalSuspendedAt), hasPortalPeople(db)),
      ),
    )
    .orderBy(asc(organizations.name), asc(accounts.type))
    .limit(LIST_LIMIT + 1);
  const page = rows.slice(0, LIST_LIMIT);
  const ids = page.map((row) => row.accountId);
  const [members, invited] = ids.length
    ? await Promise.all([
        db
          .select({ accountId: portalMemberships.accountId, email: portalMemberships.email })
          .from(portalMemberships)
          .where(and(inArray(portalMemberships.accountId, ids), isNull(portalMemberships.revokedAt)))
          .orderBy(asc(portalMemberships.email)),
        db
          .select({ accountId: portalInvitations.accountId, email: portalInvitations.email })
          .from(portalInvitations)
          .where(and(inArray(portalInvitations.accountId, ids), openInvitation))
          .orderBy(asc(portalInvitations.email)),
      ])
    : [[], []];
  const emails = (list: typeof members, accountId: string) =>
    list.filter((row) => row.accountId === accountId).map((row) => row.email);
  return {
    truncated: rows.length > LIST_LIMIT,
    accounts: page.map((row) => ({
      ...row,
      members: emails(members, row.accountId),
      invited: emails(invited, row.accountId),
    })),
  };
}

/**
 * Invitations nobody accepted, usable ones first. A canceled one is left out
 * when a reissue or a later invitation to the same person took its place.
 */
export async function listPortalInvitations(search = "") {
  const pattern = contains(search);
  const other = alias(portalInvitations, "other_invitation");
  const replaced = db
    .select({ id: other.id })
    .from(other)
    .where(
      and(
        eq(other.accountId, portalInvitations.accountId),
        eq(other.email, portalInvitations.email),
        or(
          gt(other.createdAt, portalInvitations.createdAt),
          and(isNull(other.acceptedAt), isNull(other.canceledAt)),
        ),
      ),
    );
  const rows = await db
    .select({
      ...membership,
      id: portalInvitations.id,
      email: portalInvitations.email,
      sentAt: portalInvitations.sentAt,
      expiresAt: portalInvitations.expiresAt,
      canceledAt: portalInvitations.canceledAt,
      suspendedAt: accounts.portalSuspendedAt,
      accountArchived: accounts.isArchived,
      organizationArchived: organizations.isArchived,
    })
    .from(portalInvitations)
    .innerJoin(accounts, eq(accounts.id, portalInvitations.accountId))
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .where(
      and(
        isNull(portalInvitations.acceptedAt),
        or(isNull(portalInvitations.canceledAt), notExists(replaced)),
        search
          ? or(
              ilike(organizations.name, pattern),
              ilike(portalInvitations.email, pattern),
            )
          : undefined,
      ),
    )
    .orderBy(
      asc(isNotNull(portalInvitations.canceledAt)),
      desc(portalInvitations.expiresAt),
    )
    .limit(LIST_LIMIT + 1);
  const now = new Date();
  return {
    truncated: rows.length > LIST_LIMIT,
    invitations: rows
      .slice(0, LIST_LIMIT)
      .map(({ suspendedAt, accountArchived, organizationArchived, ...invite }) => ({
        ...invite,
        status: invite.canceledAt
          ? ("canceled" as const)
          : invite.expiresAt <= now
            ? ("expired" as const)
            : ("pending" as const),
        accountStatus:
          accountArchived || organizationArchived
            ? ("archived" as const)
            : suspendedAt
              ? ("suspended" as const)
              : null,
      })),
  };
}

export async function loadPortalAccount(accountId: string) {
  if (!isUuid(accountId)) return null;
  const [account] = await db
    .select({
      ...membership,
      suspendedAt: accounts.portalSuspendedAt,
      accountArchived: accounts.isArchived,
      organizationArchived: organizations.isArchived,
    })
    .from(accounts)
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .where(eq(accounts.id, accountId));
  if (!account) return null;

  const [members, invitations, changes, openOrders, people] = await Promise.all([
    db
      .select({
        id: portalMemberships.id,
        userId: portalMemberships.userId,
        email: portalMemberships.email,
        createdAt: portalMemberships.createdAt,
      })
      .from(portalMemberships)
      .where(
        and(
          eq(portalMemberships.accountId, accountId),
          isNull(portalMemberships.revokedAt),
        ),
      )
      .orderBy(asc(portalMemberships.email)),
    db
      .select({
        id: portalInvitations.id,
        email: portalInvitations.email,
        sentAt: portalInvitations.sentAt,
        expiresAt: portalInvitations.expiresAt,
      })
      .from(portalInvitations)
      .where(and(eq(portalInvitations.accountId, accountId), openInvitation))
      .orderBy(asc(portalInvitations.email)),
    db
      .select()
      .from(portalAccessChanges)
      .where(eq(portalAccessChanges.accountId, accountId))
      .orderBy(desc(portalAccessChanges.createdAt))
      .limit(50),
    openOrderNumbers(db, accountId, account.type),
    db
      .selectDistinct({ email: portalMemberships.email })
      .from(portalMemberships)
      .where(isNull(portalMemberships.revokedAt))
      .orderBy(asc(portalMemberships.email)),
  ]);

  // Revoking access here leaves these in place, so show them beside the person.
  const other = members.length
    ? await db
        .select({ userId: portalMemberships.userId, ...membership })
        .from(portalMemberships)
        .innerJoin(accounts, eq(accounts.id, portalMemberships.accountId))
        .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
        .where(
          and(
            inArray(portalMemberships.userId, members.map((row) => row.userId)),
            isNull(portalMemberships.revokedAt),
          ),
        )
        .orderBy(asc(organizations.name), asc(accounts.type))
    : [];

  const { accountArchived, organizationArchived, ...rest } = account;
  return {
    account: { ...rest, archived: accountArchived || organizationArchived },
    members: members.map(({ userId, ...member }) => ({
      ...member,
      otherAccounts: other
        .filter((row) => row.userId === userId && row.accountId !== accountId)
        .map(({ name, type }) => ({ name, type })),
    })),
    invitations: invitations.map((invite) => ({
      ...invite,
      expired: invite.expiresAt <= new Date(),
    })),
    changes,
    openOrders,
    people: people.map((row) => row.email),
  };
}
