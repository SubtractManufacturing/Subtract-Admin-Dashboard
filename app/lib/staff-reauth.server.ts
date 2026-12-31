import { createClient } from "@supabase/supabase-js";
import { getEnv, requireEnv } from "./env.server";
import { normalizePassword } from "./password-policy";

/**
 * Checks a staff member's password without touching their session. Signing in
 * on the cookie client would replace an MFA session with a password-only one.
 */
export async function confirmStaffPassword(email: string, password: string): Promise<boolean> {
  const client = createClient(
    getEnv("SUPABASE_URL") || requireEnv("NEXT_PUBLIC_SUPABASE_URL"),
    getEnv("SUPABASE_ANON_KEY") || requireEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY"),
    { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } },
  );
  const { error } = await client.auth.signInWithPassword({
    email,
    password: normalizePassword(password),
  });
  if (error) return false;
  // Ends only the session this check created.
  await client.auth.signOut({ scope: "local" });
  return true;
}
