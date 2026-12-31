import { createHash } from "node:crypto";
import {
  createServerClient,
  parseCookieHeader,
  serializeCookieHeader,
  type CookieOptions,
} from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { getEnv } from "~/lib/env.server";
import { devMailbox } from "./dev-mailbox.server";
import { portalOrigin } from "./origin.server";

/** Same names, order and `_FILE` support as the staff clients. */
const SETTINGS = {
  url: ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"],
  anonKey: ["SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY"],
  serviceKey: ["SUPABASE_SERVICE_ROLE_KEY"],
};

function sameUrl(a: string, b: string) {
  const plain = (url: string) => (URL.canParse(url) ? new URL(url).href : url).replace(/\/+$/, "");
  return plain(a) === plain(b);
}

/**
 * The Supabase project that staff and portal users share, or what is wrong with
 * its settings. Problems name settings only, so staff pages can show them.
 *
 * The portal once had a project of its own, set by PORTAL_SUPABASE_*. Memberships
 * hold that project's user IDs, so a leftover setting that disagrees closes the
 * portal instead of silently mixing identities from two projects.
 */
function readConfig():
  | { url: string; anonKey: string; serviceKey: string }
  | { problem: string } {
  const missing: string[] = [];
  const conflicts: string[] = [];
  const read = (names: string[]) => {
    try {
      const value = names.map((name) => getEnv(name)?.trim()).find(Boolean);
      if (value) return value;
    } catch {
      // Its secret file cannot be read. Never fall back to another source.
    }
    missing.push(names[0]);
    return "";
  };
  const config = {
    url: read(SETTINGS.url),
    anonKey: read(SETTINGS.anonKey),
    serviceKey: read(SETTINGS.serviceKey),
  };
  if (missing.length)
    return { problem: `Portal sign-in is not configured. Set ${missing.join(", ")} on the server.` };
  if (!URL.canParse(config.url) || !/^https?:$/.test(new URL(config.url).protocol))
    return { problem: "Portal sign-in is not configured. SUPABASE_URL must be a valid URL." };

  for (const key of ["url", "anonKey", "serviceKey"] as const) {
    const name = "PORTAL_" + SETTINGS[key][0];
    try {
      const old = getEnv(name)?.trim();
      if (!old || old === config[key] || (key === "url" && sameUrl(old, config.url))) continue;
    } catch {
      // Unreadable, so it cannot be shown to agree.
    }
    conflicts.push(name);
  }
  if (conflicts.length)
    return {
      problem: `Portal sign-in is closed. The portal and staff now share one Supabase project, and ${conflicts.join(", ")} does not match it. Remove the old PORTAL_SUPABASE settings from the server.`,
    };
  return config;
}

function config() {
  const result = readConfig();
  if ("problem" in result) throw new Error(result.problem);
  return result;
}

/**
 * What keeps invited people from signing in, or null. Staff pages show this, so
 * it names settings and never includes their values or an underlying error.
 */
export function portalSetupProblem(): string | null {
  const missing = ["PORTAL_ORIGIN", "PUBLIC_APP_URL"].filter((name) => {
    try {
      return !getEnv(name)?.trim();
    } catch {
      return true; // Its secret file cannot be read.
    }
  });
  if (missing.length)
    return `The portal is turned off. Set ${missing.join(", ")} on the server.`;
  try {
    portalOrigin();
  } catch {
    return "The portal is turned off. PORTAL_ORIGIN and PUBLIC_APP_URL must be valid URLs with different hostnames, and PORTAL_ORIGIN must use HTTPS without a path.";
  }
  const result = readConfig();
  if ("problem" in result) return result.problem;
  try {
    devMailbox();
  } catch {
    return "Portal email is not configured. PORTAL_DEV_MAILBOX_URL only works when it, PORTAL_ORIGIN and SUPABASE_URL are all on this computer. In development, SUPABASE_URL may instead be the hosted project named by PORTAL_DEV_SUPABASE_PROJECT_REF, if PUBLIC_APP_URL is on this computer.";
  }
  return null;
}

function cookieSettings(base = "subtract-portal") {
  const secure = portalOrigin().startsWith("https:");
  // __Host- stops a sibling site from planting a session on this hostname.
  const name = (secure ? "__Host-" : "") + base;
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
  return createCookieClient(request, cookieSettings());
}

/**
 * Holds a recovery session while the person enters an authenticator code, because
 * the emailed link works only once. No page accepts this cookie as a sign-in.
 */
export function createPortalRecoveryClient(request: Request) {
  return createCookieClient(request, cookieSettings("subtract-reset"), 10 * 60);
}

function createCookieClient(
  request: Request,
  { name, options }: ReturnType<typeof cookieSettings>,
  maxAge?: number,
) {
  const { url, anonKey } = config();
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
          write(cookie.name, cookie.value, {
            ...cookie.options,
            ...options,
            ...(maxAge && cookie.value ? { maxAge } : {}),
          });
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

export function createPortalAdminClient() {
  const { url, serviceKey } = config();
  return createClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
}
