/**
 * Who may call what, for every route module. Modules are discovered, so a new
 * route is held to the staff gate until someone adds it to PUBLIC_HANDLERS and
 * says why.
 */
import "~/test/route-stage";
import type { ActionFunction, LoaderFunction } from "@remix-run/node";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { staffDirectory } from "~/test/auth-staff";
import { mockServices } from "~/test/mocks/server";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";

type Kind = "loader" | "action";
type RouteModule = { loader?: LoaderFunction; action?: ActionFunction };

// Loaded here rather than with `eager`, which would run before the route-stage mocks.
const MODULES = await Promise.all(
  Object.entries(import.meta.glob<RouteModule>("../../routes/**/*.{ts,tsx}")).map(
    async ([file, load]) => [file, await load()] as const,
  ),
);

/** Handlers that answer without a staff session, and why that is right. */
const PUBLIC_HANDLERS: Record<string, string> = {
  "login loader": "the sign-in page",
  "login action": "signing in",
  "logout loader": "only redirects to login",
  "logout action": "clears the caller's own session",
  "auth.callback loader": "Supabase sends people here to get their session",
  "setup-password loader": "invited people have no staff session yet; says only whether a session exists",
  "setup-password action": "changes the caller's own password; needs a Supabase session or invite tokens",
  "health loader": "container health check; no data",
  "api.rfq-intake.webhook loader": "always 405",
  "api.rfq-intake.webhook action": "machine caller, authenticated by HMAC signature",
  "_protected+/_layout action": "sign-out form of the app shell",
};

/** Handlers that should not be public but are. Each has a BUG test elsewhere. */
const KNOWN_OPEN: Record<string, string> = {
  "workers.mock action": "system.serial.integration.test.ts",
};

/** Elevated-only routes outside /admin and /cutover, which are matched by name. */
const ELEVATED_ELSEWHERE = ["_protected.customers.merge"];

const HANDLERS = MODULES.flatMap(([file, module]) => {
  const name = file.replace(/^.*\/routes\//, "").replace(/\.tsx?$/, "");
  const path = `/${name
    .replace(/^_protected\+\/_layout$|^_protected\.?/, "")
    .replace(/\$\w*/g, "1")
    .split(".")
    .filter((segment) => segment !== "_index")
    .join("/")}`;
  return (["loader", "action"] as const)
    .filter((kind) => module[kind])
    .map((kind) => ({ id: `${name} ${kind}`, name, kind, path, module }));
});

const GUARDED = HANDLERS.filter(({ id }) => !(id in PUBLIC_HANDLERS) && !(id in KNOWN_OPEN));
const ELEVATED = GUARDED.filter(
  ({ name }) => /^_protected\.(admin|cutover)\b/.test(name) || ELEVATED_ELSEWHERE.includes(name),
);

const PARAMS = { customerId: "1", orderId: "1", partId: "1", quoteId: "1", quotePartId: "1", userId: "1", vendorId: "1", "*": "1" };

/** Calls the handler and reports whether it looked at the submitted form. */
async function attempt(
  { kind, path, module }: { kind: Kind; path: string; module: RouteModule },
  headers: Record<string, string> = {},
) {
  if (kind === "loader") {
    return { response: await callLoader(module.loader!, path, { headers, params: PARAMS }), readForm: false };
  }
  let request: Request | undefined;
  const spied: ActionFunction = (args) => {
    request = args.request;
    return module.action!(args);
  };
  const response = await callAction(spied, path, { headers, params: PARAMS, form: { intent: "delete", id: "1" } });
  return { response, readForm: request!.bodyUsed };
}

const services = mockServices();
const staff = staffDirectory(services);
let outsider: Record<string, string>;
let disabled: Record<string, string>;
let user: Record<string, string>;

beforeAll(async () => {
  await seedStaff();
  outsider = staff.as(staff.login());
  disabled = staff.as(await staff.add({ role: "Dev", status: "disabled" }));
  user = staff.as(await staff.add({ role: "User" }));
});
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

describe("the route inventory", () => {
  it("finds the route modules", () => {
    expect(HANDLERS.length).toBeGreaterThan(60);
    expect(ELEVATED.length).toBeGreaterThan(20);
  });

  it("lists only handlers that exist as public", () => {
    const ids = HANDLERS.map(({ id }) => id);
    expect([...Object.keys(PUBLIC_HANDLERS), ...Object.keys(KNOWN_OPEN)].filter((id) => !ids.includes(id))).toEqual([]);
    expect(ELEVATED_ELSEWHERE.filter((name) => !HANDLERS.some((handler) => handler.name === name))).toEqual([]);
  });
});

describe.each(GUARDED)("$id", (handler) => {
  it("sends an anonymous request to login", async () => {
    const { response, readForm } = await attempt(handler);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/login?next=${encodeURIComponent(handler.path)}`);
    expect(readForm).toBe(false);
  });

  it.each([
    ["a Supabase login without a staff row", () => outsider, /does not have access/],
    ["a disabled staff member", () => disabled, /Account disabled/],
  ])("turns away %s and ends the session", async (_who, headers, reason) => {
    const { response, readForm } = await attempt(handler, headers());
    expect(response.status).toBe(302);
    expect(decodeURIComponent(response.headers.get("Location")!)).toMatch(/^\/login\?error=/);
    expect(decodeURIComponent(response.headers.get("Location")!)).toMatch(reason);
    expect(response.headers.get("Set-Cookie")).toMatch(/sb-supabase-auth-token=;.*Max-Age=0/);
    expect(readForm).toBe(false);
  });
});

describe.each(ELEVATED)("$id is for Admin and Dev", (handler) => {
  it("refuses role User before reading the form", async () => {
    const { response, readForm } = await attempt(handler, user);
    if (response.status === 302) expect(response.headers.get("Location")).toBe("/");
    else expect(response.status).toBe(403);
    expect(readForm).toBe(false);
  });
});
