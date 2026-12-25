/**
 * Staff members of your own for tests that change a role, a status or a
 * password, so the shared `TEST_USERS` rows stay as they are:
 *
 *   const services = mockServices();
 *   const staff = staffDirectory(services);
 *   const target = await staff.add({ role: "User" });
 *   await callLoader(loader, "/", { headers: staff.as(target) });
 *
 * Supabase knows every login added here; rows and their events go after the file.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray, or } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, beforeEach } from "vitest";

import { db } from "~/lib/db";
import { eventLogs, loginAuditLogs, users, type User } from "~/lib/db/schema";
import type { mockServices } from "./mocks/server";
import {
  SESSION_COOKIE,
  SUPABASE_TEST_URL,
  sessionCookieValue,
  supabaseSession,
  supabaseUser,
  type TestUser,
} from "./mocks/users";

type StaffInput = Partial<Pick<User, "id" | "email" | "role" | "status" | "isArchived">>;

function subjectOf(request: Request): string | undefined {
  try {
    const token = request.headers.get("authorization")?.split(" ")[1] ?? "";
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
  } catch {
    return undefined;
  }
}

export function staffDirectory(services: ReturnType<typeof mockServices>) {
  const logins: TestUser[] = [];

  /** A Supabase login only: no `public.users` row, so no access. */
  function login(input: StaffInput = {}): TestUser {
    const id = input.id ?? randomUUID();
    const created: TestUser = {
      id,
      email: input.email ?? `${id}@staff.example`,
      name: `Staff ${id.slice(0, 8)}`,
      role: input.role ?? "User",
      password: `password-${id}`,
    };
    logins.push(created);
    return created;
  }

  async function add(input: StaffInput = {}): Promise<TestUser> {
    const created = login(input);
    await db.insert(users).values({
      id: created.id,
      email: created.email,
      name: created.name,
      role: created.role,
      status: input.status ?? "active",
      isArchived: input.isArchived ?? false,
    });
    return created;
  }

  beforeEach(() => {
    // Returning nothing passes the request on to the shared handlers.
    services.use(
      http.get(`${SUPABASE_TEST_URL}/auth/v1/user`, ({ request }) => {
        const user = logins.find(({ id }) => id === subjectOf(request));
        return user && HttpResponse.json(supabaseUser(user));
      }),
      http.post(`${SUPABASE_TEST_URL}/auth/v1/token`, async ({ request }) => {
        const body = (await request.clone().json()) as { email?: string; password?: string };
        const user = logins.find(
          ({ email, password }) => email === body.email && password === body.password,
        );
        return user && HttpResponse.json(supabaseSession(user));
      }),
    );
  });

  afterAll(async () => {
    const ids = logins.map(({ id }) => id);
    if (ids.length === 0) return;
    await db
      .delete(eventLogs)
      .where(or(inArray(eventLogs.userId, ids), inArray(eventLogs.entityId, ids)));
    await db.delete(loginAuditLogs).where(inArray(loginAuditLogs.email, logins.map(({ email }) => email)));
    await db.delete(users).where(inArray(users.id, ids));
  });

  return {
    add,
    login,
    as: (user: TestUser) => ({ Cookie: `${SESSION_COOKIE}=${sessionCookieValue(user)}` }),
    row: async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0],
  };
}
