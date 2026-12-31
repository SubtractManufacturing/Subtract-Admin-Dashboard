import { parseCookieHeader, serializeCookieHeader } from "@supabase/ssr";
import { createClient, type User } from "@supabase/supabase-js";
import { and, eq, sql } from "drizzle-orm";
import { createLoginAuditLog } from "./audit-log";
import { db } from "./db";
import { users } from "./db/schema";
import { normalizeEmail } from "./email-normalize";
import { getEnv } from "./env.server";
import { recoveryRateLimiter, staffMfaRateLimiter } from "./rate-limiter";
import {
  hasVerifiedMfa,
  isAuthOutage,
  verifiedTotpFactor,
  verifyTotpCode,
} from "./staff-mfa.server";
import { activateInvitedStaff, getUserById } from "./users";

/**
 * Staff invitations and password recovery. Both start from an emailed link whose
 * token the page posts here, and both end with a new password and no session, so
 * the normal sign-in and its MFA check always follow. The email
 * templates in docs/portal-auth.md must match.
 */
export type StaffLinkType = "invite" | "recovery";

type LinkSession = { access_token: string; refresh_token: string };

const UNAVAILABLE = "Sign-in is temporarily unavailable. Try again in a few minutes.";
const LINK_UNUSABLE = "This link has expired or was already used.";
const COOKIE_SECONDS = 10 * 60;

/** Keeps its session in memory, so verifying a link never signs anyone in. */
function createLinkClient() {
  const url = getEnv("SUPABASE_URL") || getEnv("NEXT_PUBLIC_SUPABASE_URL")!;
  const key = getEnv("SUPABASE_ANON_KEY") || getEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY")!;
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
}

/** The address our own proxy appended. Earlier entries are client-supplied. */
function proxyAddress(request: Request) {
  return request.headers.get("X-Forwarded-For")?.split(",").at(-1)?.trim() || "unknown";
}

async function isActiveStaff(userId: string) {
  const user = await getUserById(userId);
  return user?.status === "active" && !user.isArchived;
}

/** Asks Supabase to send its recovery email. Returns whether it accepted. */
export async function requestRecoveryEmail(email: string): Promise<boolean> {
  const { error } = await createLinkClient().auth.resetPasswordForEmail(email);
  if (error) console.error("Could not send a staff recovery email", error.code);
  return !error;
}

/**
 * Emails a recovery link if the address belongs to active staff. Run this
 * without awaiting it so neither the answer nor its timing reveals that.
 */
export async function sendStaffRecovery(request: Request, input: string): Promise<void> {
  const email = normalizeEmail(input);
  if (!email) return;
  const limits = [`staff-email:${email}`, `staff-address:${proxyAddress(request)}`];
  if (limits.some((key) => recoveryRateLimiter.isBlocked(key).blocked)) return;
  for (const key of limits) recoveryRateLimiter.recordAttempt(key);

  try {
    const [staff] = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(sql`lower(${users.email})`, email),
          eq(users.status, "active"),
          eq(users.isArchived, false),
        ),
      )
      .limit(1);
    if (staff) await requestRecoveryEmail(email);
  } catch {
    // The error can carry the address.
    console.error("Could not send a staff recovery email");
  }
}

/**
 * Uses up an emailed link. Supabase looks up each type among its own tokens, so
 * a recovery link never passes as an invitation. This is the only place an
 * invitation activates staff. Recovery restores no access.
 */
export async function redeemStaffLink(
  type: StaffLinkType,
  token: string,
): Promise<{ error: string } | { session: LinkSession }> {
  if (!token) return { error: LINK_UNUSABLE };
  const client = createLinkClient();
  const { data, error } = await client.auth.verifyOtp({ token_hash: token, type });
  if (error && isAuthOutage(error)) return { error: UNAVAILABLE };
  if (error || !data.user || !data.session) return { error: LINK_UNUSABLE };

  const { id, invited_at } = data.user;
  const admit = async () => {
    // Sign-up confirmations share the invitation's token type.
    if (type === "invite" && invited_at) await activateInvitedStaff(id);
    return isActiveStaff(id);
  };
  let admitted: boolean;
  try {
    // The link is already spent, so retry once for transient errors.
    admitted = await admit().catch(admit);
  } catch (cause) {
    console.error("Could not check staff access for an emailed link:", cause);
    await client.auth.signOut({ scope: "local" });
    return {
      error:
        type === "invite"
          ? "We could not finish your invitation. Ask your administrator to invite you again."
          : "We could not check your account. Request a new link and try again.",
    };
  }
  if (!admitted) {
    await client.auth.signOut({ scope: "local" });
    return {
      error:
        "This link is not for an active staff account. If you use the customer or vendor portal, reset your password there. Otherwise contact your administrator.",
    };
  }
  return { session: data.session };
}

function cookieSettings() {
  const secure = process.env.NODE_ENV === "production";
  return {
    name: (secure ? "__Host-" : "") + "subtract-staff-password",
    options: { path: "/", httpOnly: true, sameSite: "strict", secure } as const,
  };
}

/**
 * Holds the verified session between opening the link and saving the password.
 * It is separate from the staff session, which these pages never create. `type`
 * only picks the wording. Pass null to forget the step.
 */
export function setPasswordStep(
  headers: Headers,
  step: { type: StaffLinkType; session: LinkSession } | null,
) {
  const { name, options } = cookieSettings();
  const value = step
    ? JSON.stringify({
        type: step.type,
        access_token: step.session.access_token,
        refresh_token: step.session.refresh_token,
      })
    : "";
  headers.append(
    "Set-Cookie",
    serializeCookieHeader(name, value, { ...options, maxAge: step ? COOKIE_SECONDS : 0 }),
  );
}

function readPasswordStep(request: Request) {
  const { name } = cookieSettings();
  const value = parseCookieHeader(request.headers.get("Cookie") ?? "").find(
    (cookie) => cookie.name === name,
  )?.value;
  if (!value) return null;
  try {
    const { type, access_token, refresh_token } = JSON.parse(value);
    if (typeof access_token !== "string" || typeof refresh_token !== "string") return null;
    return {
      type: type === "invite" ? ("invite" as const) : ("recovery" as const),
      session: { access_token, refresh_token },
    };
  } catch {
    return null;
  }
}

/** The step this browser has open, checked with Supabase and the staff table. */
export async function openPasswordStep(request: Request) {
  const step = readPasswordStep(request);
  if (!step) return null;
  const client = createLinkClient();
  const { data, error } = await client.auth.setSession(step.session);
  if (error && isAuthOutage(error))
    throw new Response(UNAVAILABLE, {
      status: 503,
      headers: { "Cache-Control": "private, no-store" },
    });
  const { user, session } = data;
  if (error || !user || !session || !(await isActiveStaff(user.id))) return null;
  return {
    client,
    type: step.type,
    user,
    needsCode: Boolean(verifiedTotpFactor(user)) && !hasVerifiedMfa(session.access_token, user),
  };
}

type PasswordStep = NonNullable<Awaited<ReturnType<typeof openPasswordStep>>>;

/** Counts and records codes together with /mfa, so using both gives no extra guesses. */
async function codeProblem(
  request: Request,
  client: PasswordStep["client"],
  user: User,
  input: string,
): Promise<string | null> {
  const code = input.replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) return "Enter the 6-digit code from your app.";
  const audit = (failureReason: string) =>
    createLoginAuditLog({
      email: user.email ?? "",
      userId: user.id,
      ipAddress: proxyAddress(request),
      userAgent: request.headers.get("User-Agent") || "unknown",
      success: false,
      failureReason,
    });

  if (staffMfaRateLimiter.isBlocked(user.id).blocked) {
    await audit("mfa_rate_limited");
    return "Too many incorrect codes. Wait 15 minutes, then request a new link.";
  }
  // Count the attempt before the check so parallel guesses cannot slip past.
  staffMfaRateLimiter.recordAttempt(user.id);
  const failure = await verifyTotpCode({ supabase: client, user }, code, "");
  if (failure) {
    await audit(failure.reason);
    return failure.error;
  }
  staffMfaRateLimiter.reset(user.id);
  return null;
}

/**
 * Saves the password, then ends every session including this one. Staff with an
 * authenticator must use it first, so a mailbox alone cannot replace their
 * password. Supabase enforces the same rule on `updateUser`; the admin API does
 * not, so never use it here.
 *
 * Returns null on success. On failure `session` is what the browser should keep
 * to try again, or null when it needs a new link.
 */
export async function saveStaffPassword(
  request: Request,
  { client, user, needsCode }: PasswordStep,
  input: { password: string; code: string; name?: string },
): Promise<{ error: string; session: LinkSession | null } | null> {
  const retry = async (error: string) => ({
    error,
    session: (await client.auth.getSession()).data.session,
  });

  const problem = needsCode && (await codeProblem(request, client, user, input.code));
  if (problem) return retry(problem);

  const { error } = await client.auth.updateUser({
    password: input.password,
    ...(input.name ? { data: { name: input.name } } : {}),
  });
  if (error) {
    if (error.code === "same_password")
      return retry("Choose a password that is different from your current one.");
    if (error.code === "weak_password")
      return retry("That password is too easy to guess. Choose a different one.");
    if (error.code === "validation_failed")
      return retry("That password cannot be used. Try a shorter one.");
    console.error("Could not save a staff password", error.code);
    return retry(
      isAuthOutage(error)
        ? UNAVAILABLE
        : "We could not save your password. Request a new link and try again.",
    );
  }

  const signOut = () => client.auth.signOut({ scope: "global" });
  let ended = await signOut();
  if (ended.error) ended = await signOut();
  if (!ended.error) return null;
  console.error("Could not end sessions after a staff password change", ended.error.code);
  return {
    error:
      "Your password changed, but we could not confirm that your other devices were signed out. Request a new link and choose another password.",
    session: null,
  };
}
