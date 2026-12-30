import { createHash } from "node:crypto";
import {
  createServerClient,
  parseCookieHeader,
  serializeCookieHeader,
  type CookieOptions,
} from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { getEnv, requireEnv } from "~/lib/env.server";
import { portalOrigin } from "./origin.server";

function isLoopback(url: string) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
}

function instance(url: string) {
  return isLoopback(url) ? "loopback:" + new URL(url).port : new URL(url).origin;
}

/**
 * Portal identities live in their own Supabase project. Staff passwords cannot
 * be changed here, and a portal token is worthless against the staff project.
 */
function config() {
  const url = requireEnv("PORTAL_SUPABASE_URL").trim();
  const anonKey = requireEnv("PORTAL_SUPABASE_ANON_KEY").trim();
  const serviceKey = requireEnv("PORTAL_SUPABASE_SERVICE_ROLE_KEY").trim();
  const staffUrl =
    getEnv("SUPABASE_URL") || getEnv("NEXT_PUBLIC_SUPABASE_URL");
  // Every local Supabase stack ships with the same demo keys, so local
  // instances are told apart by port.
  const local = isLoopback(url);
  const staffKeys = [
    getEnv("SUPABASE_ANON_KEY"),
    getEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY"),
    getEnv("SUPABASE_SERVICE_ROLE_KEY"),
  ].map((key) => key?.trim());
  if (
    (staffUrl && instance(staffUrl.trim()) === instance(url)) ||
    (!local && (staffKeys.includes(anonKey) || staffKeys.includes(serviceKey)))
  )
    throw new Error("The portal must use a different Supabase project than staff.");
  return { url, anonKey, serviceKey };
}

/**
 * What keeps invited people from signing in, or null. Staff pages show this, so
 * it names settings and never includes their values or an underlying error.
 */
export function portalSetupProblem(): string | null {
  const missing = [
    "PORTAL_ORIGIN",
    "PUBLIC_APP_URL",
    "PORTAL_SUPABASE_URL",
    "PORTAL_SUPABASE_ANON_KEY",
    "PORTAL_SUPABASE_SERVICE_ROLE_KEY",
  ].filter((name) => {
    try {
      return !getEnv(name)?.trim();
    } catch {
      return true; // Its secret file cannot be read.
    }
  });
  if (missing.length) {
    const state = missing.includes("PORTAL_ORIGIN")
      ? "The portal is turned off."
      : "Portal sign-in is not configured.";
    return `${state} Set ${missing.join(", ")} on the server.`;
  }
  try {
    portalOrigin();
  } catch {
    return "The portal is turned off. PORTAL_ORIGIN and PUBLIC_APP_URL must be valid URLs with different hostnames, and PORTAL_ORIGIN must use HTTPS without a path.";
  }
  try {
    config();
  } catch {
    return "Portal sign-in is not configured. PORTAL_SUPABASE_URL and its keys must belong to a different Supabase project than staff.";
  }
  return null;
}

function cookieSettings() {
  const secure = portalOrigin().startsWith("https:");
  // __Host- stops a sibling site from planting a session on this hostname.
  const name = (secure ? "__Host-" : "") + "subtract-portal";
  const options = { path: "/", httpOnly: true, sameSite: "lax", secure } as const;
  return { name, options };
}

const INVITE_COOKIE = "subtract-invite";

function inviteCookieName() {
  return (cookieSettings().options.secure ? "__Host-" : "") + INVITE_COOKIE;
}

/** The invitation this browser opened, kept across sign-in and sign-out. */
export function readInviteToken(request: Request): string {
  const name = inviteCookieName();
  return (
    parseCookieHeader(request.headers.get("Cookie") ?? "").find(
      (cookie) => cookie.name === name,
    )?.value ?? ""
  );
}

/**
 * Names one invitation without revealing its token. Tabs share the cookie, so
 * each form sends the fingerprint of the invitation it displays. The prefix
 * keeps this different from the token hash stored in the database.
 */
export function inviteFingerprint(token: string): string {
  return createHash("sha256").update("portal-invite-form:" + token).digest("base64url");
}

/** Pass null to forget it. */
export function setInviteToken(headers: Headers, token: string | null) {
  headers.append(
    "Set-Cookie",
    serializeCookieHeader(inviteCookieName(), token ?? "", {
      ...cookieSettings().options,
      maxAge: token ? 60 * 60 : 0,
    }),
  );
}

/**
 * Cookie-backed client. Append `headers` to every response, redirects included.
 * Set other cookies only after the last auth call, which rewrites Set-Cookie.
 */
export function createPortalClient(request: Request) {
  const { url, anonKey } = config();
  const { name, options } = cookieSettings();
  const received = parseCookieHeader(request.headers.get("Cookie") ?? "").map(
    (cookie) => ({ name: cookie.name, value: cookie.value ?? "" }),
  );
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  const written = new Map<string, [string, CookieOptions]>();

  // Replace earlier values so a response never sets one cookie twice.
  function write(cookie: string, value: string, settings: CookieOptions) {
    written.set(cookie, [value, settings]);
    headers.delete("Set-Cookie");
    for (const [key, [text, details]] of written)
      headers.append("Set-Cookie", serializeCookieHeader(key, text, details));
  }

  const supabase = createServerClient(url, anonKey, {
    cookieOptions: { name, ...options },
    cookies: {
      getAll: () => received,
      setAll(cookies: { name: string; value: string; options: CookieOptions }[]) {
        for (const cookie of cookies)
          write(cookie.name, cookie.value, { ...cookie.options, ...options });
      },
    },
  });

  /** Expire the cookies even when Supabase cannot be reached. */
  function clearCookies() {
    const names = [...received.map((cookie) => cookie.name), ...written.keys()];
    for (const cookie of new Set(names))
      if (cookie.startsWith(name)) write(cookie, "", { ...options, maxAge: 0 });
  }

  return { supabase, headers, clearCookies };
}

const stateless = {
  auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
};

/** Holds a recovery session in memory for one request. */
export function createStatelessPortalClient() {
  const { url, anonKey } = config();
  return createClient(url, anonKey, stateless);
}

export function createPortalAdminClient() {
  const { url, serviceKey } = config();
  return createClient(url, serviceKey, stateless);
}
