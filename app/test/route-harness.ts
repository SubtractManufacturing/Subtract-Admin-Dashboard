/**
 * Runs Remix loaders and actions the way the server does, against real
 * Postgres, with only the third-party HTTP services mocked. The session
 * cookie, `requireStaff`, the staff row and `authorize()` are all real.
 *
 *   import "~/test/route-stage";           // traffic gate open, stage Unlocked
 *   const services = mockServices();
 *   beforeAll(seedStaff);
 *   const response = await callAction(route.action, "/quotes/1", { as: "admin", form: { intent: "x" }, params });
 */
import type { ActionFunction, LoaderFunction } from "@remix-run/node";

import { db } from "~/lib/db";
import { users } from "~/lib/db/schema";
import {
  SESSION_COOKIE,
  STAFF_USERS,
  TEST_USERS,
  sessionCookieValue,
} from "./mocks/users";

export const TEST_ORIGIN = "http://localhost:3000";

/** Inserts the staff rows the test sessions need. Safe to run concurrently. */
export async function seedStaff(): Promise<void> {
  await db
    .insert(users)
    .values(STAFF_USERS.map(({ id, email, name, role }) => ({ id, email, name, role, status: "active" as const })))
    .onConflictDoNothing();
}

type CallOptions = {
  /** Which synthetic user is signed in; omit for an anonymous request. */
  as?: keyof typeof TEST_USERS;
  params?: Record<string, string>;
  headers?: Record<string, string>;
};

type FormValue = string | Blob | Array<string | Blob>;

type ActionOptions = CallOptions & {
  method?: string;
  form?: Record<string, FormValue>;
  json?: unknown;
};

function cookieHeader(as: CallOptions["as"]): Record<string, string> {
  return as ? { Cookie: `${SESSION_COOKIE}=${sessionCookieValue(TEST_USERS[as])}` } : {};
}

/** Remix treats a thrown Response as the result; anything else is a crash. */
async function settle(run: () => unknown): Promise<Response> {
  try {
    const result = await run();
    if (result instanceof Response) return result;
    return Response.json(result ?? null);
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
}

export function callLoader(
  loader: LoaderFunction,
  path: string,
  { as, params = {}, headers }: CallOptions = {},
): Promise<Response> {
  const request = new Request(new URL(path, TEST_ORIGIN), {
    headers: { ...cookieHeader(as), ...headers },
  });
  return settle(() => loader({ request, params, context: {} }));
}

export function callAction(
  action: ActionFunction,
  path: string,
  { as, params = {}, headers, method = "POST", form, json }: ActionOptions = {},
): Promise<Response> {
  let body: BodyInit | undefined;
  const extra: Record<string, string> = {};
  if (json !== undefined) {
    body = JSON.stringify(json);
    extra["Content-Type"] = "application/json";
  } else if (form) {
    const entries = Object.entries(form).flatMap(([key, value]) =>
      (Array.isArray(value) ? value : [value]).map((item) => [key, item] as const),
    );
    // Remix forms post urlencoded unless a file is attached.
    const hasFile = entries.some(([, value]) => typeof value !== "string");
    const target = hasFile ? new FormData() : new URLSearchParams();
    for (const [key, value] of entries) (target as FormData).append(key, value as string);
    body = target;
  }
  const request = new Request(new URL(path, TEST_ORIGIN), {
    method,
    headers: { ...cookieHeader(as), ...extra, ...headers },
    body,
  });
  return settle(() => action({ request, params, context: {} }));
}
