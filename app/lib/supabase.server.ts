import {
  createServerClient as createSupabaseServerClient,
  parseCookieHeader,
  serializeCookieHeader,
} from '@supabase/ssr';
import type { CookieOptions } from '@supabase/ssr';
import { getEnv } from './env.server';
import { refusePortalHost } from './portal/origin.server';

const supabaseUrl =
  getEnv('SUPABASE_URL') || getEnv('NEXT_PUBLIC_SUPABASE_URL')!;
const supabaseAnonKey =
  getEnv('SUPABASE_ANON_KEY') || getEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY')!;

const sessionExpiryRaw = getEnv('SESSION_EXPIRY');
const parsedExpiry = sessionExpiryRaw ? parseInt(sessionExpiryRaw, 10) : NaN;
const sessionExpirySeconds =
  Number.isFinite(parsedExpiry) && parsedExpiry > 0
    ? parsedExpiry
    : undefined;

const LAST_ACTIVITY_COOKIE = 'sb-last-activity';

function isAuthCookie(key: string): boolean {
  return key.startsWith('sb-') && key !== LAST_ACTIVITY_COOKIE;
}

/**
 * Applied to every staff cookie. There is no Domain, so the browser never sends
 * them to another hostname such as the portal. HttpOnly is safe because no
 * browser code reads the session.
 */
function staffCookieOptions() {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
  } as const;
}

/**
 * Staff session client for loader/action functions. Never runs on the portal
 * host. Append `headers` to every response, redirects included: they carry the
 * refreshed session. `clearAuthCookies` expires it even when Supabase cannot be
 * reached.
 */
export function createServerClient(request: Request) {
  refusePortalHost(request);
  const received = parseCookieHeader(request.headers.get('Cookie') ?? '').map(
    ({ name, value }) => ({ name, value: value ?? '' }),
  );
  const headers = new Headers();
  const written = new Map<string, [string, CookieOptions]>();

  // Replace earlier values so a response never sets one cookie twice.
  function write(name: string, value: string, maxAge?: number) {
    written.set(name, [value, { ...staffCookieOptions(), maxAge }]);
    headers.delete('Set-Cookie');
    for (const [key, [text, options]] of written) {
      headers.append('Set-Cookie', serializeCookieHeader(key, text, options));
    }
  }

  function touchLastActivity() {
    if (sessionExpirySeconds === undefined) return;
    const now = Math.floor(Date.now() / 1000);
    write(LAST_ACTIVITY_COOKIE, now.toString(), sessionExpirySeconds);
  }

  function clearAuthCookies() {
    const names = [...received.map(({ name }) => name), ...written.keys()];
    for (const name of new Set(names)) {
      if (isAuthCookie(name)) write(name, '', 0);
    }
    write(LAST_ACTIVITY_COOKIE, '', 0);
  }

  let sessionExpired = false;
  if (sessionExpirySeconds !== undefined) {
    const lastActivity = received.find(
      ({ name }) => name === LAST_ACTIVITY_COOKIE,
    )?.value;

    if (lastActivity) {
      const lastActivityTime = parseInt(lastActivity, 10);
      const now = Math.floor(Date.now() / 1000);
      sessionExpired =
        !Number.isFinite(lastActivityTime) ||
        now - lastActivityTime > sessionExpirySeconds;
    } else {
      // Inactivity marker missing but auth cookies remain → treat as expired
      sessionExpired = received.some(
        ({ name, value }) => isAuthCookie(name) && value,
      );
    }
  }

  const supabase = createSupabaseServerClient(supabaseUrl, supabaseAnonKey, {
    cookieOptions: staffCookieOptions(),
    cookies: {
      getAll: () =>
        sessionExpired
          ? received.filter(({ name }) => !isAuthCookie(name))
          : received,
      setAll(
        cookies: { name: string; value: string; options: CookieOptions }[],
      ) {
        for (const { name, value, options } of cookies) {
          write(name, value, options.maxAge);
        }
        // A sign-in that replaces an expired session needs a fresh marker, or
        // the next request would treat the new session as expired too.
        if (sessionExpired && cookies.some(({ value }) => value)) {
          touchLastActivity();
        }
      },
    },
  });

  if (sessionExpired) clearAuthCookies();
  else touchLastActivity();

  return { supabase, headers, clearAuthCookies };
}
