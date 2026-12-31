import { redirect } from "@remix-run/node";
import { getEnv } from "~/lib/env.server";

function hostname(value: string): string | null {
  try {
    // "portal.test." reaches the same site as "portal.test".
    return new URL(value).hostname.replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

/**
 * The public origin of the customer and vendor portal. Throws when the portal
 * is disabled (PORTAL_ORIGIN unset) or misconfigured. Cookies ignore ports, so
 * the portal needs its own hostname.
 */
export function portalOrigin(): string {
  const value = getEnv("PORTAL_ORIGIN")?.trim();
  if (!value) throw new Error("PORTAL_ORIGIN is not configured. The portal is disabled.");

  const url = URL.canParse(value) ? new URL(value) : null;
  const local =
    url?.hostname === "localhost" || url?.hostname.endsWith(".localhost");
  if (
    !url ||
    (url.origin !== value && url.origin + "/" !== value) ||
    !(url.protocol === "https:" || (local && url.protocol === "http:"))
  )
    throw new Error("PORTAL_ORIGIN must be an HTTPS origin without a path.");

  const staff = hostname(getEnv("PUBLIC_APP_URL")?.trim() ?? "");
  if (!staff)
    throw new Error("PUBLIC_APP_URL must be a valid URL when PORTAL_ORIGIN is set.");
  if (staff === hostname(value))
    throw new Error("PORTAL_ORIGIN must use a different hostname than PUBLIC_APP_URL.");
  return url.origin;
}

/**
 * An emailed link. The token is a fragment, which browsers never send, so it
 * stays out of request logs, proxies and referrers. The page posts it instead.
 */
export function portalLink(path: "/portal/invite" | "/portal/reset", token: string) {
  return `${portalOrigin()}${path}#token=${encodeURIComponent(token)}`;
}

/** Where staff reset the password they share with the portal. */
export function staffRecoveryLink() {
  portalOrigin(); // Also checks PUBLIC_APP_URL.
  return new URL("/forgot-password", getEnv("PUBLIC_APP_URL")!.trim()).href;
}

/**
 * True when any name the request arrived under is the portal hostname. Matching
 * the forwarded host too means a proxy that rewrites Host cannot expose staff
 * pages on the portal domain. Spoofing it only makes a request more restricted:
 * portal requests never accept staff sessions.
 */
export function isPortalRequest(request: Request): boolean {
  let portal: string | null;
  try {
    portal = hostname(portalOrigin());
  } catch {
    return false;
  }
  const forwarded = request.headers.get("X-Forwarded-Host")?.split(",") ?? [];
  return [
    request.url,
    ...[request.headers.get("Host"), ...forwarded].map((host) =>
      host ? "http://" + host.trim() : "",
    ),
  ].some((value) => hostname(value) === portal);
}

function notFound(): never {
  throw new Response("Not found", {
    status: 404,
    statusText: "Not Found",
    headers: { "Cache-Control": "private, no-store" },
  });
}

/** Staff-only code calls this before reading a session or doing any work. */
export function refusePortalHost(request: Request): void {
  if (isPortalRequest(request)) notFound();
}

/** Checks the host only. Portal routes need `requirePortalHost` instead. */
export function refuseStaffHost(request: Request): void {
  if (!isPortalRequest(request)) notFound();
}

/**
 * Accepts only a form posted from a page on the portal itself. Sign-out alone
 * uses this directly. Other portal actions need `requirePortalPost`, which also
 * waits for the database permission check.
 */
export function refuseForeignPost(request: Request): void {
  refuseStaffHost(request);
  if (request.method !== "POST")
    throw new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  if (request.headers.get("Origin") !== portalOrigin())
    throw new Response("Invalid origin", { status: 403 });
}

/**
 * Page routing per host, run by the root loader. Resource routes and actions
 * skip the root loader, so they enforce the same boundary themselves.
 */
export function enforceDocumentHost(request: Request): void {
  const { pathname } = new URL(request.url);
  const portalPage = pathname === "/portal" || pathname.startsWith("/portal/");
  if (!isPortalRequest(request)) {
    if (portalPage) notFound();
    return;
  }
  if (pathname === "/") throw redirect("/portal");
  if (!portalPage && !pathname.startsWith("/v/")) notFound();
}

const RETURN_PATHS = /^\/(v\/|portal\/(accounts|profile|customer\/|invite))/;

/** Where to go after signing in: a known portal page, never another site. */
export function safePortalPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/")) return null;
  const base = "http://portal.invalid";
  if (!URL.canParse(value, base)) return null;
  // Parsing resolves "..", backslashes and control characters as a browser would.
  const url = new URL(value, base);
  if (url.origin !== base || !RETURN_PATHS.test(url.pathname)) return null;
  // Portal pages take no query worth keeping, and these paths are logged.
  return url.pathname.startsWith("/v/") ? url.pathname + url.search : url.pathname;
}
