import { createLoginAuditLog } from "~/lib/audit-log";
import { normalizeEmail } from "~/lib/email-normalize";
import { normalizePassword, validatePasswordPolicy } from "~/lib/password-policy";
import { checkPasswordAgainstHibp } from "~/lib/password-security.server";
import {
  portalAddressRateLimiter,
  portalLoginRateLimiter,
  recoveryRateLimiter,
  staffMfaRateLimiter,
} from "~/lib/rate-limiter";
import { verifiedTotpFactor, verifyTotpCode } from "~/lib/staff-mfa.server";
import { endPortalSession, isAuthOutage, type PortalSession } from "./auth.server";
import { assertPortalEmailReady, sendPortalEmail } from "./email.server";
import {
  acceptPortalInvite,
  getPortalInvite,
  hasPortalInvite,
  listPortalMemberships,
  type PortalMembership,
} from "./memberships.server";
import { portalLink, staffRecoveryLink } from "./origin.server";
import { findStaffSignIn } from "./staff.server";
import { createPortalAdminClient, type createPortalRecoveryClient } from "./supabase.server";

const UNAVAILABLE = "Sign-in is temporarily unavailable. Try again in a few minutes.";
export const INVITE_UNUSABLE =
  "This invitation has expired or is no longer valid. Ask Subtract for a new one.";

export const STAFF_SETUP_FIRST =
  "This email has a staff invitation that is not finished. Finish it from its own email first, then open your portal invitation again.";
const NO_ACCESS =
  "This sign-in has no active portal access. If you have a new invitation, open the link in that email again. Otherwise contact Subtract.";

function audit(
  request: Request,
  email: string,
  result: { userId?: string; failureReason?: string },
) {
  return createLoginAuditLog({
    source: "portal",
    email: email.slice(0, 320),
    userId: result.userId,
    ipAddress: proxyAddress(request),
    userAgent: request.headers.get("User-Agent") || "unknown",
    success: !result.failureReason,
    failureReason: result.failureReason,
  });
}

/** The address our own proxy appended. Earlier entries are client-supplied. */
function proxyAddress(request: Request) {
  return request.headers.get("X-Forwarded-For")?.split(",").at(-1)?.trim() || "unknown";
}

/**
 * Signs in and leaves the session cookies on `session.headers`. Someone without
 * an active membership is signed straight out, unless they hold an open
 * invitation addressed to them. `inviteOnly` means that invitation is all they
 * can use until they accept it.
 */
export async function signInToPortal(
  request: Request,
  session: PortalSession,
  input: { email: string; password: string; inviteToken: string },
): Promise<{ error: string } | { inviteOnly: boolean }> {
  const email = normalizeEmail(input.email);
  if (!email || !input.password) return { error: "Enter your email and password." };

  const address = proxyAddress(request);
  const limit = `${address}:${email}`;
  if (
    portalLoginRateLimiter.isBlocked(limit).blocked ||
    portalAddressRateLimiter.isBlocked(address).blocked
  ) {
    await audit(request, email, { failureReason: "rate_limited" });
    return { error: "Too many sign-in attempts. Wait 15 minutes and try again." };
  }
  // Count the attempt before the check so parallel guesses cannot slip past.
  portalLoginRateLimiter.recordAttempt(limit);
  portalAddressRateLimiter.recordAttempt(address);

  const { data, error } = await session.supabase.auth.signInWithPassword({
    email,
    password: normalizePassword(input.password),
  });
  if (error || !data.user) {
    const outage = !error || isAuthOutage(error);
    await audit(request, email, {
      failureReason: outage ? "auth_unavailable" : "invalid_credentials",
    });
    return { error: outage ? UNAVAILABLE : "The email or password is incorrect." };
  }
  portalLoginRateLimiter.reset(limit);

  const userId = data.user.id;
  const inviteOnly = (await listPortalMemberships(userId)).length === 0;
  if (inviteOnly) {
    const invite = input.inviteToken && (await getPortalInvite(input.inviteToken));
    if (!invite || normalizeEmail(invite.email) !== email) {
      await endPortalSession(session);
      await audit(request, email, { userId, failureReason: "no_active_membership" });
      return { error: NO_ACCESS };
    }
    if ((await findStaffSignIn({ userId }))?.state === "unfinished") {
      await endPortalSession(session);
      await audit(request, email, { userId, failureReason: "staff_setup_unfinished" });
      return { error: STAFF_SETUP_FIRST };
    }
  }
  await audit(request, email, { userId });
  return { inviteOnly };
}

export async function passwordProblem(password: string, confirmation: string) {
  const value = normalizePassword(password);
  if (value !== normalizePassword(confirmation)) return "The passwords do not match.";
  const policy = validatePasswordPolicy(value);
  if (policy) return policy;
  // Only a hash prefix leaves the server. An outage does not block anyone.
  return (await checkPasswordAgainstHibp(value)).isPwned
    ? "This password has appeared in a data breach. Choose a different one."
    : null;
}

type Accepted = { membership: PortalMembership } | { error: string; existing?: true };

export async function acceptInvite(
  token: string,
  identity: { userId: string; email: string },
): Promise<Accepted> {
  if ((await findStaffSignIn({ userId: identity.userId }))?.state === "unfinished")
    return { error: STAFF_SETUP_FIRST };
  try {
    return { membership: await acceptPortalInvite(token, identity) };
  } catch (error) {
    if (!(error instanceof Response)) throw error;
    return {
      error:
        error.status === 403
          ? "This invitation is for a different email address."
          : INVITE_UNUSABLE,
    };
  }
}

/**
 * Creates the first credentials for an invited person, then accepts. The link
 * reached their mailbox, which verifies the email. The admin API works while
 * public registration is off, and it refuses an email that already has a
 * password instead of replacing it.
 */
export async function createInvitedUser(
  request: Request,
  session: PortalSession,
  token: string,
  input: { name: string; password: string },
): Promise<Accepted> {
  const invite = await getPortalInvite(token);
  if (!invite) return { error: INVITE_UNUSABLE };
  if ((await findStaffSignIn({ email: invite.email }))?.state === "unfinished")
    return { error: STAFF_SETUP_FIRST };

  const password = normalizePassword(input.password);
  const { data, error } = await createPortalAdminClient().auth.admin.createUser({
    email: invite.email,
    password,
    email_confirm: true,
    user_metadata: { name: input.name },
  });
  if (error?.code === "email_exists" || error?.code === "user_already_exists")
    return {
      error: "This email already has a Subtract sign-in. Use its password to accept.",
      existing: true,
    };
  if (error || !data.user) {
    console.error("Could not create a portal user", error?.code);
    return { error: "We could not set up your sign-in. Try again in a few minutes." };
  }

  const accepted = await acceptInvite(token, {
    userId: data.user.id,
    email: invite.email,
  });
  if ("error" in accepted) return accepted;

  const signIn = await session.supabase.auth.signInWithPassword({
    email: invite.email,
    password,
  });
  await audit(request, invite.email, {
    userId: data.user.id,
    failureReason: signIn.error ? "auth_unavailable" : undefined,
  });
  return accepted;
}

/** Someone who can use the portal now, or could after accepting an invitation. */
async function mayUsePortal(userId: string, email: string) {
  return (await listPortalMemberships(userId)).length > 0 || (await hasPortalInvite(email));
}

/** The recovery email for one address, or null if the portal owes it none. */
async function recoveryEmail(email: string) {
  let staff = await findStaffSignIn({ email });
  let userId = staff?.userId;
  let token = "";
  if (!staff) {
    // Nothing is sent yet. This also finds the ID, which decides everything else.
    const { data, error } = await createPortalAdminClient().auth.admin.generateLink({
      type: "recovery",
      email,
    });
    if (error?.code === "user_not_found") return null;
    if (error) throw error;
    token = data.properties.hashed_token;
    userId = data.user.id;
    // The staff record may hold an older address.
    staff = await findStaffSignIn({ userId });
  }
  if (!userId || !(await mayUsePortal(userId, email))) return null;

  if (staff?.state === "unfinished")
    return {
      subject: "Finish setting up your Subtract sign-in",
      body: "Someone asked to reset the password for this email. There is no password yet, because your Subtract staff invitation is not finished.\n\nOpen the staff invitation email to finish it, then use the same sign-in for the portal. If you cannot find it, ask Subtract for a new one.",
    };
  if (staff)
    return {
      subject: "Reset your Subtract password",
      body: `Someone asked to reset the password for your Subtract sign-in. You use the same password for the staff site and the portal, so change it on the staff site.\n\n[Go to staff password reset](${staffRecoveryLink()})\n\nIf you did not ask for this, ignore this email. Your password stays the same.`,
    };
  return {
    subject: "Reset your Subtract password",
    body: `Someone asked to reset the password for your Subtract sign-in.\n\n[Reset password](${portalLink("/portal/reset", token)})\n\nThe link works once and expires soon. Changing the password signs you out everywhere you use this email with Subtract. It does not change what you can access. If you did not ask for this, ignore this email. Your password stays the same.`,
  };
}

/**
 * Emails a way to reset the password if the address can use the portal. Run this
 * without awaiting it so the response time cannot reveal whether it does.
 */
export async function sendRecoveryLink(request: Request, input: string) {
  const email = normalizeEmail(input);
  if (!email) return;
  const limits = [`email:${email}`, `address:${proxyAddress(request)}`];
  const blocked = limits.some((key) => recoveryRateLimiter.isBlocked(key).blocked);
  if (blocked) return;
  for (const key of limits) recoveryRateLimiter.recordAttempt(key);

  try {
    await assertPortalEmailReady(email);
    const message = await recoveryEmail(email);
    if (message) await sendPortalEmail({ to: email, ...message });
  } catch {
    // The error can carry the address or the link.
    console.error("Could not send a portal recovery email");
  }
}

/** Why the portal must not change this person's password, or null. */
async function resetRefusal(userId: string, email: string) {
  const staff = await findStaffSignIn({ userId });
  if (staff?.state === "unfinished") return STAFF_SETUP_FIRST;
  if (staff)
    return "You use this password for the staff site too. Choose “Forgot password” on the staff sign-in page to change it.";
  return (await mayUsePortal(userId, email)) ? null : NO_ACCESS;
}

export type ResetResult =
  | "changed"
  /** `code` asks for an authenticator code. `link` means the link is used up. */
  | { step: "code" | "link"; error: string | null };

const LINK_USED = "This link has expired or was already used. Request a new one.";

/**
 * Changes the password only. It restores no membership, signs nobody in and
 * ends every session that used the old password, on the staff site too.
 *
 * A link can come from Supabase itself or predate a staff invitation, so who may
 * reset is decided here again. The person's own recovery session makes the change:
 * unlike the admin API, Supabase then refuses anyone who has an authenticator and
 * did not use it. Former staff keep theirs, so they need a code here.
 *
 * Without a `code` this uses up the link. With one, it continues the session that
 * the first call left in `session`.
 */
export async function resetPassword(
  request: Request,
  session: ReturnType<typeof createPortalRecoveryClient>,
  input: { token: string; password: string; code: string | null },
): Promise<ResetResult> {
  const { auth } = session.supabase;
  /** The recovery session must not outlive a refusal. */
  const stop = async (error: string): Promise<ResetResult> => {
    await endPortalSession(session);
    return { step: "link", error };
  };

  if (input.code === null) {
    const { error } = await auth.verifyOtp({ token_hash: input.token, type: "recovery" });
    if (error) return { step: "link", error: isAuthOutage(error) ? UNAVAILABLE : LINK_USED };
  }
  const { data, error } = await auth.getUser();
  if (error && isAuthOutage(error)) {
    if (input.code !== null) return { step: "code", error: UNAVAILABLE };
    return stop("Sign-in is temporarily unavailable. Request a new link in a few minutes.");
  }
  const user = data.user;
  if (!user) return stop(LINK_USED);
  const email = normalizeEmail(user.email) ?? "";

  const refusal = await resetRefusal(user.id, email);
  if (refusal) return stop(refusal);

  if (verifiedTotpFactor(user)) {
    if (input.code === null) return { step: "code", error: null };
    const code = input.code.replace(/\s/g, "");
    if (!/^\d{6}$/.test(code))
      return { step: "code", error: "Enter the 6-digit code from your app." };
    // Shared with the staff site, so using both does not double the guesses.
    if (staffMfaRateLimiter.isBlocked(user.id).blocked) {
      await audit(request, email, { userId: user.id, failureReason: "mfa_rate_limited" });
      return stop("Too many incorrect codes. Wait 15 minutes, then request a new link.");
    }
    staffMfaRateLimiter.recordAttempt(user.id);
    const failure = await verifyTotpCode({ supabase: session.supabase, user }, code, "");
    if (failure) {
      await audit(request, email, { userId: user.id, failureReason: failure.reason });
      return { step: "code", error: failure.error };
    }
    staffMfaRateLimiter.reset(user.id);
  } else if (input.code !== null) {
    // Only someone asked for a code can have reached this step.
    return stop(LINK_USED);
  }

  const update = await auth.updateUser({ password: normalizePassword(input.password) });
  if (update.error) {
    if (update.error.code === "same_password")
      return stop(
        "That is already your password. Sign in with it, or request a new link to choose a different one.",
      );
    console.error("Could not update a portal password", update.error.code);
    return stop("We could not change your password. Request a new link and try again.");
  }
  const ended = await auth.signOut({ scope: "global" });
  session.clearCookies();
  return ended.error
    ? {
        step: "link",
        error:
          "Your password changed, but we could not sign out your other devices. Request a new link and try again.",
      }
    : "changed";
}
