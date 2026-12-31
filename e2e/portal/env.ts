/** Where the portal suite may connect. Every address must be on this computer. */
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";

// The shell wins over .env.local, which wins over .env, as in the dev server.
const env = loadEnv("development", fileURLToPath(new URL("../..", import.meta.url)), "");

// Errors name the setting, never its value.
export function setting(name: string, source: Record<string, string | undefined> = env): string {
  const value = source[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function localUrl(name: string, source?: Record<string, string | undefined>): string {
  const value = setting(name, source);
  const local = /^(([\w-]+\.)*localhost|127\.0\.0\.1|\[::1\])$/;
  if (!URL.canParse(value) || !local.test(new URL(value).hostname))
    throw new Error(`${name} must be a URL on this computer`);
  return value;
}

/** The staff site, on its own hostname because cookies ignore ports. */
export function staffOrigin(): string {
  const { hostname, origin } = new URL(localUrl("PUBLIC_APP_URL"));
  if (hostname === new URL(localUrl("PORTAL_ORIGIN")).hostname)
    throw new Error("PUBLIC_APP_URL and PORTAL_ORIGIN must have different hostnames");
  return origin;
}

/**
 * The one Supabase project that staff and the portal share. The tests create and
 * delete its users, and .env may name a hosted project, so the address and both
 * keys come from the shell only. It must be the project the running app uses.
 */
export function supabase() {
  return {
    url: localUrl("SUPABASE_URL", process.env),
    serviceRoleKey: setting("SUPABASE_SERVICE_ROLE_KEY", process.env),
    anonKey: setting("SUPABASE_ANON_KEY", process.env),
  };
}

/**
 * The tests add and remove rows, so this never falls back to DATABASE_URL or an
 * env file. It must be the database that the running portal uses.
 */
export function databaseUrl(): string {
  const value = localUrl("PORTAL_E2E_DATABASE_URL", process.env);
  // Parameters can redirect a connection, and a local database needs none.
  if (new URL(value).search) throw new Error("PORTAL_E2E_DATABASE_URL must not have parameters");
  return value;
}
