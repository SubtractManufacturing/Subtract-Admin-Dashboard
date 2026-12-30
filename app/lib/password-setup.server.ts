/**
 * Who may set a new password without giving the current one: people who have
 * none yet, and people who just proved they own the mailbox by following an
 * invite or reset link. An ordinary open session may not, so that a borrowed
 * one is not enough to take over the account.
 */
import { createHmac, randomBytes } from "node:crypto";
import { createCookie } from "@remix-run/node";
import type { SupabaseClient, User as SupabaseUser } from "@supabase/supabase-js";

import { getEnv } from "./env.server";
import { normalizePassword } from "./password-policy";
import { loginRateLimiter } from "./rate-limiter";
import { getUserById } from "./users";

const LINK_VALID_SECONDS = 30 * 60;

// Without the service role key links last until the server restarts.
const secret = createHmac("sha256", getEnv("SUPABASE_SERVICE_ROLE_KEY") || randomBytes(32))
  .update("password-link")
  .digest("hex");

const linkCookie = createCookie("password-link", {
  path: "/setup-password",
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  secrets: [secret],
});

/** Set-Cookie value for someone who arrived through a verified invite or reset link. */
export function rememberPasswordLink(userId: string): Promise<string> {
  return linkCookie.serialize(
    { userId, expiresAt: Date.now() + LINK_VALID_SECONDS * 1000 },
    { maxAge: LINK_VALID_SECONDS },
  );
}

export function forgetPasswordLink(): Promise<string> {
  return linkCookie.serialize("", { maxAge: 0 });
}

async function hasPasswordLink(request: Request, userId: string): Promise<boolean> {
  const link = await linkCookie.parse(request.headers.get("Cookie"));
  return link?.userId === userId && link.expiresAt > Date.now();
}

const EMAIL_LINK_METHODS = ["otp", "magiclink", "recovery", "invite"];

/**
 * Links sent from the Supabase dashboard put the session in the page address
 * and never pass the callback. Supabase signs into the token how and when the
 * session began. Only call this with a token Supabase has just accepted.
 */
function startedByEmailLink(accessToken: string): boolean {
  try {
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8"));
    const since = Date.now() / 1000 - LINK_VALID_SECONDS;
    return (
      Array.isArray(claims.amr) &&
      claims.amr.some(
        (entry: { method?: string; timestamp?: number }) =>
          EMAIL_LINK_METHODS.includes(entry?.method ?? "") && Number(entry.timestamp) > since,
      )
    );
  } catch {
    return false;
  }
}

export async function passwordSetupFor(
  request: Request,
  user: Pick<SupabaseUser, "id">,
  accessToken: string,
): Promise<{ firstTime: boolean; needsCurrentPassword: boolean }> {
  const staff = await getUserById(user.id);
  // Pending ends at the first page behind the staff gate, after the password is set.
  const firstTime = !staff || staff.status === "pending";
  return {
    firstTime,
    needsCurrentPassword:
      !firstTime &&
      !startedByEmailLink(accessToken) &&
      !(await hasPasswordLink(request, user.id)),
  };
}

/** Why the current password was not accepted, or null when it was. */
export async function checkCurrentPassword(
  supabase: SupabaseClient,
  user: Pick<SupabaseUser, "id" | "email">,
  password: string,
): Promise<string | null> {
  if (!password) return "Enter your current password.";

  const key = `current-password:${user.id}`;
  if (loginRateLimiter.isBlocked(key).blocked) {
    return "Too many wrong passwords. Please try again in 30 minutes.";
  }
  const { error } = await supabase.auth.signInWithPassword({
    email: user.email ?? "",
    password: normalizePassword(password),
  });
  if (error) {
    loginRateLimiter.recordAttempt(key);
    return "Your current password is not correct.";
  }
  loginRateLimiter.reset(key);
  return null;
}
