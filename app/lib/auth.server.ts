import { requireTraffic } from "./organizations/gate.server";
import { createServerClient } from "./supabase.server";
import { redirect } from "@remix-run/node";
import { syncStaffUser } from "./users";
import { assertAuthorized } from "./authorization/authorize";
import { refusePortalHost } from "./portal/origin.server";
import { hasVerifiedMfa, isAuthOutage, staffReturnPath } from "./staff-mfa.server";
import {
  resolveStaffActor,
  type StaffGateDenial,
} from "./authorization/staff-gate";

const STAFF_GATE_MESSAGES: Record<StaffGateDenial, string> = {
  not_provisioned:
    "This account does not have access. Contact your administrator.",
  disabled: "Account disabled. Contact your administrator.",
  archived: "Account disabled. Contact your administrator.",
};

type StaffClient = ReturnType<typeof createServerClient>;

/**
 * Ends this browser's staff session and leaves the person's other sessions,
 * portal included, alone. The cookies go even when Supabase cannot be reached.
 */
export async function endStaffSession({
  supabase,
  clearAuthCookies,
}: Pick<StaffClient, "supabase" | "clearAuthCookies">) {
  const { error } = await supabase.auth.signOut({ scope: "local" });
  if (error) console.error("Could not end a staff session in Supabase", error.code);
  clearAuthCookies();
}

/**
 * Resolves the signed-in Supabase identity to a staff actor, or null with the
 * reason it was refused. A session proves identity only; staff status needs an
 * active `public.users` row (see {@link resolveStaffActor}). `mfa` is true only
 * when this session passed a second factor the person still has.
 */
async function resolveStaffSession(request: Request) {
  refusePortalHost(request);
  const client = createServerClient(request);
  const { supabase, headers } = client;

  // The cookie is untrusted. getUser(token) has Supabase check this exact
  // token, so its claims can be read afterwards.
  const {
    data: { session },
    error: sessionError,
  } = await supabase.auth.getSession();
  const token = session?.access_token;
  const { data, error: userError } = token
    ? await supabase.auth.getUser(token)
    : { data: { user: null }, error: null };
  const user = data.user;

  const error = sessionError ?? userError;
  if (error && isAuthOutage(error)) {
    throw new Response("Sign-in is temporarily unavailable. Try again in a few minutes.", {
      status: 503,
      headers,
    });
  }
  if (!token || !user) return { ...client, user: null, gate: null, mfa: false } as const;

  const gate = await resolveStaffActor(
    {
      id: user.id,
      email: user.email,
      name: user.user_metadata?.name ?? null,
    },
    { syncStaffUser },
  );

  return { ...client, user, gate, mfa: hasVerifiedMfa(token, user) } as const;
}

/**
 * Active staff, whether or not they have passed MFA. Only `/mfa` may use this.
 * Everything else needs {@link requireStaff}. Unknown Supabase users are signed
 * out and sent to login; they are never auto-provisioned.
 */
export async function requireStaffIdentity(request: Request) {
  const session = await resolveStaffSession(request);
  const { supabase, headers, user, gate, mfa } = session;

  if (!user || !gate) {
    const url = new URL(request.url);
    // The MFA page forwards the page it was opened for, not itself.
    const next =
      url.pathname === "/mfa"
        ? staffReturnPath(url.searchParams.get("next"))
        : url.pathname + url.search;
    throw redirect(`/login?next=${encodeURIComponent(next)}`, { headers });
  }

  if (!gate.ok) {
    await endStaffSession(session);
    throw redirect(
      `/login?error=${encodeURIComponent(STAFF_GATE_MESSAGES[gate.reason])}`,
      { headers },
    );
  }

  return { supabase, headers, user, actor: gate.actor, mfa };
}

/**
 * Staff gate for every internal (`_protected`) loader and action. Requires a
 * valid session that passed MFA AND an active internal staff record, then
 * checks the `app.access` action through the authorization seam.
 */
export async function requireStaff(request: Request) {
  const { supabase, headers, user, actor, mfa } =
    await requireStaffIdentity(request);

  if (!mfa) {
    const url = new URL(request.url);
    throw redirect(`/mfa?next=${encodeURIComponent(url.pathname + url.search)}`, {
      headers,
    });
  }

  try {
    assertAuthorized(actor, "app.access");

    const path = new URL(request.url).pathname;
    if (path === "/cutover" || path.startsWith("/cutover/")) {
      assertAuthorized(actor, "cutover.view");
    } else {
      await requireTraffic();
    }
  } catch (error) {
    // A refusal must still deliver a refreshed session, or the next request
    // reuses a spent refresh token and Supabase ends the session.
    if (error instanceof Response) throw withAuthHeaders(error, headers);
    throw error;
  }

  // Build userDetails from Supabase auth metadata
  const userDetails = {
    id: user.id,
    email: user.email || "",
    name: user.user_metadata?.name || null,
    role: actor.role,
    createdAt: new Date(user.created_at),
  };

  return { user, userDetails, actor, supabase, headers };
}

/**
 * @deprecated Every current caller is an internal route; use {@link requireStaff}.
 * Remove this alias once the remaining `requireAuth` call sites are renamed.
 */
export const requireAuth = requireStaff;

/** Like {@link requireStaff}, but returns no user instead of redirecting. */
export async function getOptionalAuth(request: Request) {
  const session = await resolveStaffSession(request);
  const { supabase, headers, user, gate, mfa } = session;

  if (!user || !gate) {
    return { user: null, userDetails: null, supabase, headers };
  }

  if (!gate.ok) {
    await endStaffSession(session);
    return { user: null, userDetails: null, supabase, headers };
  }

  // Keep the session: the person can still finish MFA.
  if (!mfa) return { user: null, userDetails: null, supabase, headers };

  const userDetails = {
    id: user.id,
    email: user.email || "",
    name: user.user_metadata?.name || null,
    role: gate.actor.role,
    createdAt: new Date(user.created_at),
  };

  return { user, userDetails, supabase, headers };
}

/** Part asset admin flyout: mesh / CAD history / drawings — Admin and Dev only, no feature flags */
export function canUsePartAssetAdmin(role?: string | null): boolean {
  return role === "Admin" || role === "Dev";
}

// Helper to merge response headers with auth headers
export function withAuthHeaders(response: Response, headers: Headers): Response {
  headers.forEach((value, key) => {
    response.headers.append(key, value);
  });
  return response;
}
