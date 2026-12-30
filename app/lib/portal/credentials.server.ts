import { createLoginAuditLog } from "~/lib/audit-log";
import { normalizeEmail } from "~/lib/email-normalize";
import { normalizePassword, validatePasswordPolicy } from "~/lib/password-policy";
import { checkPasswordAgainstHibp } from "~/lib/password-security.server";
import { portalLoginRateLimiter, recoveryRateLimiter } from "~/lib/rate-limiter";
import { endPortalSession, isAuthOutage, type PortalSession } from "./auth.server";
import { sendPortalEmail } from "./email.server";
import {
  acceptPortalInvite,
  getPortalInvite,
  listPortalMemberships,
  type PortalMembership,
} from "./memberships.server";
import { portalLink } from "./origin.server";
import {
  createPortalAdminClient,
  createStatelessPortalClient,
} from "./supabase.server";

const UNAVAILABLE = "Sign-in is temporarily unavailable. Try again in a few minutes.";
export const INVITE_UNUSABLE =
  "This invitation has expired or is no longer valid. Ask Subtract for a new one.";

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

  const limit = `${proxyAddress(request)}:${email}`;
  if (portalLoginRateLimiter.isBlocked(limit).blocked) {
    await audit(request, email, { failureReason: "rate_limited" });
    return { error: "Too many sign-in attempts. Wait 15 minutes and try again." };
  }
  // Count the attempt before the check so parallel guesses cannot slip past.
  portalLoginRateLimiter.recordAttempt(limit);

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
      await endPortalSession(session, "global");
      await audit(request, email, { userId, failureReason: "no_active_membership" });
      return {
        error:
          "This sign-in has no active portal access. If you have a new invitation, open the link in that email again. Otherwise contact Subtract.",
      };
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

  const password = normalizePassword(input.password);
  const { data, error } = await createPortalAdminClient().auth.admin.createUser({
    email: invite.email,
    password,
    email_confirm: true,
    user_metadata: { name: input.name },
  });
  if (error?.code === "email_exists" || error?.code === "user_already_exists")
    return {
      error: "You already have a portal sign-in. Sign in with it to accept.",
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

/**
 * Emails a one-use recovery link if the address has a portal sign-in. Run this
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
    const { data, error } = await createPortalAdminClient().auth.admin.generateLink({
      type: "recovery",
      email,
    });
    if (error) {
      if (error.code !== "user_not_found") throw error;
      return;
    }
    const link = portalLink("/portal/reset", data.properties.hashed_token);
    await sendPortalEmail({
      to: email,
      subject: "Reset your Subtract portal password",
      body: `Someone asked to reset the password for your Subtract portal sign-in.\n\n[Reset password](${link})\n\nThe link works once and expires soon. If you did not ask for this, ignore this email. Your password stays the same.`,
    });
  } catch {
    // The error can carry the address or the link.
    console.error("Could not send a portal recovery email");
  }
}

/**
 * Changes the password only. It restores no membership, signs nobody in and
 * ends every session that used the old password.
 */
export async function resetPassword(token: string, password: string): Promise<string | null> {
  const client = createStatelessPortalClient();
  const { data, error } = await client.auth.verifyOtp({
    token_hash: token,
    type: "recovery",
  });
  if (error && isAuthOutage(error)) return UNAVAILABLE;
  if (error || !data.user)
    return "This link has expired or was already used. Request a new one.";

  // The admin call also works when the project requires a recent sign-in.
  const update = await createPortalAdminClient().auth.admin.updateUserById(
    data.user.id,
    { password: normalizePassword(password) },
  );
  if (update.error) {
    console.error("Could not update a portal password", update.error.code);
    return "We could not change your password. Request a new link and try again.";
  }
  const ended = await client.auth.signOut({ scope: "global" });
  return ended.error
    ? "Your password changed, but we could not sign out your other devices. Request a new link and try again."
    : null;
}
