/**
 * Synthetic Supabase identities shared by the Vitest route tests and the
 * Playwright run. The app must also have a `public.users` row for each one
 * (see `seedStaff`); a session alone never grants access.
 */
export type TestUser = {
  id: string;
  email: string;
  name: string;
  role: "Admin" | "Dev" | "User";
  password: string;
};

export const TEST_USERS = {
  admin: {
    id: "00000000-0000-4000-9000-000000000001",
    email: "admin@staff.example",
    name: "Avery Admin",
    role: "Admin",
    password: "correct-horse-admin",
  },
  dev: {
    id: "00000000-0000-4000-9000-000000000002",
    email: "dev@staff.example",
    name: "Devon Dev",
    role: "Dev",
    password: "correct-horse-dev",
  },
  user: {
    id: "00000000-0000-4000-9000-000000000003",
    email: "user@staff.example",
    name: "Sky Staff",
    role: "User",
    password: "correct-horse-user",
  },
  /** Has a Supabase login but no `public.users` row: must be refused. */
  outsider: {
    id: "00000000-0000-4000-9000-000000000009",
    email: "outsider@elsewhere.example",
    name: "Olive Outsider",
    role: "User",
    password: "correct-horse-outsider",
  },
} as const satisfies Record<string, TestUser>;

export const STAFF_USERS = [TEST_USERS.admin, TEST_USERS.dev, TEST_USERS.user];

export const SUPABASE_TEST_URL = "http://supabase.test";
/** `@supabase/ssr` names the cookie after the first label of the host. */
export const SESSION_COOKIE = "sb-supabase-auth-token";

export function supabaseUser(user: TestUser) {
  return {
    id: user.id,
    aud: "authenticated",
    role: "authenticated",
    email: user.email,
    user_metadata: { name: user.name },
    app_metadata: {},
    identities: [],
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

const b64url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** Unsigned but well-formed: only the mocked auth server ever checks it. */
export function supabaseSession(user: TestUser) {
  const expiresAt = Math.floor(Date.now() / 1000) + 24 * 3600;
  return {
    access_token: [
      b64url({ alg: "HS256", typ: "JWT" }),
      b64url({
        sub: user.id,
        email: user.email,
        role: "authenticated",
        aud: "authenticated",
        exp: expiresAt,
      }),
      "signature",
    ].join("."),
    refresh_token: `refresh-${user.id}`,
    token_type: "bearer",
    expires_in: 24 * 3600,
    expires_at: expiresAt,
    user: supabaseUser(user),
  };
}

export function sessionCookieValue(user: TestUser): string {
  return `base64-${b64url(supabaseSession(user))}`;
}

export function userFromBearer(header: string | null): TestUser | null {
  try {
    const token = (header ?? "").replace(/^Bearer\s+/i, "");
    const claims = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as { sub?: string };
    return Object.values(TEST_USERS).find((user) => user.id === claims.sub) ?? null;
  } catch {
    return null;
  }
}
