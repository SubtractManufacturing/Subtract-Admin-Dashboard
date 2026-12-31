import type { SupabaseClient, User } from "@supabase/supabase-js";

/** Supabase could not answer. That says nothing about the credentials. */
export function isAuthOutage(error: { status?: number }) {
  return !error.status || error.status === 429 || error.status >= 500;
}

/** Read from the user record that Supabase returned, never from the cookie. */
export function verifiedTotpFactor(user: User) {
  return user.factors?.find(
    (factor) => factor.factor_type === "totp" && factor.status === "verified",
  );
}

/**
 * Whether a session passed MFA. Pass a token only after `getUser(token)`
 * accepted it, because this does not check the signature.
 *
 * The factor must also still exist. When an administrator removes the factor of
 * a lost device, tokens already issued keep their `aal2` claim until they
 * expire. This check stops those tokens at once.
 */
export function hasVerifiedMfa(verifiedToken: string, user: User): boolean {
  if (!verifiedTotpFactor(user)) return false;
  try {
    const payload = Buffer.from(verifiedToken.split(".")[1], "base64url");
    return JSON.parse(payload.toString("utf8")).aal === "aal2";
  } catch {
    return false;
  }
}

const AUTH_PAGES = /^\/(login|logout|mfa)\/?$/;

/** Where to go after signing in: a path on this site, never an auth page. */
export function staffReturnPath(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  const base = "http://staff.invalid";
  if (!URL.canParse(value, base)) return "/";
  // Parsing resolves "..", backslashes and control characters as a browser would.
  const { origin, pathname, search, hash } = new URL(value, base);
  // "/.//evil.test" stays on this origin but leaves a path that would not.
  if (origin !== base || pathname.startsWith("//") || AUTH_PAGES.test(pathname))
    return "/";
  return pathname + search + hash;
}

type StaffAuth = { supabase: Pick<SupabaseClient, "auth">; user: User };

export type TotpEnrollment = { factorId: string; qrCode: string; secret: string };

/**
 * Starts authenticator setup. Callers must confirm active staff first. An
 * abandoned attempt never shows its secret again, so replace it.
 */
export async function startTotpEnrollment({
  supabase,
  user,
}: StaffAuth): Promise<TotpEnrollment | { error: string }> {
  for (const factor of user.factors ?? []) {
    if (factor.factor_type !== "totp" || factor.status === "verified") continue;
    const { error } = await supabase.auth.mfa.unenroll({ factorId: factor.id });
    if (error && error.code !== "mfa_factor_not_found") {
      console.error("Could not remove an unfinished staff MFA factor", error.code);
      return { error: "We could not start setup. Try again in a few minutes." };
    }
  }
  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Authenticator app",
    issuer: "Subtract staff",
  });
  if (error) {
    console.error("Could not start staff MFA enrollment", error.code);
    return { error: "We could not start setup. Try again in a few minutes." };
  }
  return { factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret };
}

/**
 * Checks a code and, when it is right, raises the session to AAL2. Someone with
 * a verified authenticator must use that one. `setupFactorId` applies only to
 * their own unfinished setup.
 */
export async function verifyTotpCode(
  { supabase, user }: StaffAuth,
  code: string,
  setupFactorId: string,
): Promise<{ error: string; reason: string } | null> {
  const factor =
    verifiedTotpFactor(user) ??
    user.factors?.find(
      (item) => item.factor_type === "totp" && item.id === setupFactorId,
    );
  if (!factor)
    return { error: "This setup is out of date. Start it again.", reason: "mfa_factor_not_found" };

  const { error } = await supabase.auth.mfa.challengeAndVerify({
    factorId: factor.id,
    code,
  });
  if (!error) return null;

  if (error.code === "mfa_verification_failed")
    return {
      error: "That code is not right. Enter the newest code from your app.",
      reason: "mfa_invalid_code",
    };
  if (error.code === "mfa_factor_not_found")
    return { error: "This setup is out of date. Start it again.", reason: error.code };
  console.error("Could not verify a staff MFA code", error.code);
  return {
    error: "We could not check the code. Try again in a few minutes.",
    reason: isAuthOutage(error) ? "auth_unavailable" : (error.code ?? "mfa_failed"),
  };
}
