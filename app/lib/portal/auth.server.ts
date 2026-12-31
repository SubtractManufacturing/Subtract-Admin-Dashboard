import { redirect } from "@remix-run/node";
import type { User } from "@supabase/supabase-js";
import { requireTraffic } from "~/lib/organizations/gate.server";
import { listPortalMemberships, type PortalMembership } from "./memberships.server";
import { requirePortalHost } from "./readiness.server";
import { createPortalClient } from "./supabase.server";

export type PortalSession = ReturnType<typeof createPortalClient> & {
  user: (User & { email: string }) | null;
};

/** Supabase could not answer. That says nothing about the credentials. */
export function isAuthOutage(error: { status?: number }) {
  return !error.status || error.status === 429 || error.status >= 500;
}

/**
 * Who is signed in, checked with Supabase. This grants nothing: only the
 * invitation and sign-out flows may use it without a membership check.
 */
export async function portalSession(request: Request): Promise<PortalSession> {
  await requirePortalHost(request);
  await requireTraffic();
  const client = createPortalClient(request);
  const {
    data: { user },
    error,
  } = await client.supabase.auth.getUser();
  if (error && isAuthOutage(error))
    throw new Response("Sign-in is temporarily unavailable.", {
      status: 503,
      headers: client.headers,
    });
  const verified = user?.email && user.email_confirmed_at;
  return { ...client, user: verified ? { ...user, email: user.email! } : null };
}

/**
 * Ends this session only. The same person may be signed in to the staff site, or
 * to the portal elsewhere, where every request checks their membership anyway.
 */
export async function endPortalSession({
  supabase,
  clearCookies,
}: Pick<PortalSession, "supabase" | "clearCookies">) {
  const { error } = await supabase.auth.signOut({ scope: "local" });
  if (error) console.error("Could not end a portal session in Supabase");
  clearCookies();
}

export function displayName(user: User) {
  const name: unknown = user.user_metadata?.name;
  return typeof name === "string" ? name.trim().slice(0, 100) : "";
}

export type PortalIdentity = {
  userId: string;
  email: string;
  name: string;
  /** Refreshed session cookies. Send these with every response. */
  headers: Headers;
  /** Accounts this person can use right now. */
  memberships: PortalMembership[];
};

/**
 * Gate for every signed-in portal page, action and file. Membership is read
 * live, so revoking someone's last one ends their session on the next request.
 * Callers still check access to the particular account.
 */
export async function requirePortalIdentity(
  request: Request,
): Promise<PortalIdentity> {
  const session = await portalSession(request);
  const { user, headers } = session;
  if (!user) {
    const { pathname, search } = new URL(request.url);
    const next =
      request.method === "GET"
        ? "?next=" + encodeURIComponent(pathname + search)
        : "";
    throw redirect("/portal/login" + next, { headers });
  }
  const memberships = await listPortalMemberships(user.id);
  if (memberships.length === 0) {
    await endPortalSession(session);
    throw redirect("/portal/login?ended=1", { headers });
  }
  return {
    userId: user.id,
    email: user.email,
    name: displayName(user),
    headers,
    memberships,
  };
}

export function accountHome({ accountId, type }: Pick<PortalMembership, "accountId" | "type">) {
  return type === "vendor"
    ? `/v/${accountId}/board`
    : `/portal/customer/${accountId}`;
}
