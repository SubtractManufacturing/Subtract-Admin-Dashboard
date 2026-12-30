import { isPortalRequest, portalOrigin } from "~/lib/portal/origin.server";
import { isSameOriginPost } from "~/lib/route-actions/origin.server";

/**
 * Every /v write checks this. On the portal host the browser must name exactly
 * the configured PORTAL_ORIGIN, whatever host, port or scheme a proxy reports.
 * The Dev preview keeps the staff site's own check.
 */
export function isShopPost(request: Request): boolean {
  if (!isPortalRequest(request)) return isSameOriginPost(request);
  return (
    request.method === "POST" &&
    request.headers.get("Origin") === portalOrigin()
  );
}
