import { isIPv4 } from "node:net";

function isLocalHost(hostname: string): boolean {
  if (["localhost", "127.0.0.1", "[::1]"].includes(hostname)) return true;
  // Vite binds to the LAN for phone testing. Restrict that exception to
  // literal private IPv4 or unique-local IPv6 addresses in development.
  if (process.env.NODE_ENV !== "development") return false;
  if (!isIPv4(hostname)) return /^\[f[cd][0-9a-f]{2}:/.test(hostname);
  const [first, second] = hostname.split(".").map(Number);
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

/** Expect HTTPS at the public edge even when Remix sees the internal HTTP hop. */
export function isSameOriginPost(request: Request): boolean {
  if (request.method !== "POST") return false;
  const url = new URL(request.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;

  // Forwarding headers can only rule out direct HTTP. Their values never
  // supply a trusted host, port or scheme.
  const forwarded = [
    "Forwarded",
    "X-Forwarded-Proto",
    "X-Forwarded-Host",
    "X-Forwarded-For",
    "X-Forwarded-Port",
  ].some((name) => request.headers.has(name));
  if (forwarded || !isLocalHost(url.hostname)) url.protocol = "https:";

  // Remix Express can take the port from X-Forwarded-Host. Require the
  // preserved Host to agree, allowing an explicit default port.
  const host = request.headers.get("Host")?.toLowerCase();
  const defaultPort = url.protocol === "https:" ? "443" : "80";
  const explicitHost = `${url.hostname}:${url.port || defaultPort}`;
  if (host !== undefined && host !== url.host && host !== explicitHost) return false;

  // Compare the serialized origin verbatim so credentials, paths, lists,
  // opaque origins and missing headers all fail closed.
  return request.headers.get("Origin") === url.origin;
}
