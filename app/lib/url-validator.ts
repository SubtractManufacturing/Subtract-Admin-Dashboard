/**
 * Where to send someone after signing in or following an email link. Only a
 * path on this site is accepted; the path is returned as a browser resolves
 * it, so what was checked is what the browser follows.
 */
export function getSafeRedirectUrl(
  url: string | null,
  request: Request,
  fallback: string = "/"
): string {
  if (!url) return fallback;

  // One leading slash. Browsers read "\" as "/" and drop tabs and line breaks,
  // so "/\evil.example" and "/<tab>/evil.example" would be other sites.
  // eslint-disable-next-line no-control-regex
  if (!/^\/(?!\/)/.test(url) || /[\\\x00-\x1f\x7f]/.test(url)) return fallback;

  const suspiciousPatterns = [
    /\.\.\//, // Directory traversal
    /%2e%2e/i, // URL encoded directory traversal
    /\/{3,}/, // Multiple slashes
  ];
  if (suspiciousPatterns.some((pattern) => pattern.test(url))) return fallback;

  try {
    const { origin, pathname, search, hash } = new URL(url, request.url);
    // "/./" segments are gone now, so "/.//evil.example" shows itself here.
    if (origin !== new URL(request.url).origin || pathname.startsWith("//")) return fallback;
    return pathname + search + hash;
  } catch {
    return fallback;
  }
}

/**
 * List of allowed redirect paths for authentication flows
 */
export const ALLOWED_AUTH_REDIRECTS = [
  "/",
  "/dashboard",
  "/customers",
  "/crm",
  "/vendors",
  "/orders",
  "/ActionItems",
  "/settings",
  "/login",
];

/**
 * Checks if a path is in the allowed list of auth redirects
 */
export function isAllowedAuthRedirect(path: string): boolean {
  if (path.startsWith("//")) return false;
  return ALLOWED_AUTH_REDIRECTS.some(allowed => 
    path === allowed || path.startsWith(allowed + "/") || path.startsWith(allowed + "?")
  );
}
