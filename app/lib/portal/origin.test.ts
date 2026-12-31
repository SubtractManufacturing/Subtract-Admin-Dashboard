import { readdirSync } from "node:fs";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearEnvCache } from "~/lib/env.server";
import {
  enforceDocumentHost,
  isPortalRequest,
  portalLink,
  portalOrigin,
  safePortalPath,
} from "./origin.server";

const { connection } = vi.hoisted(() => ({ connection: vi.fn() }));
// Any session check or query before the host check fails the test.
vi.mock("~/lib/db", () => ({
  db: new Proxy({}, { get: (_, name) => (name === "then" ? undefined : connection()) }),
  client: {},
}));

// The check has failed, so no portal route may do any work.
vi.mock("./permissions.server", () => ({
  verifyPortalPermissions: async () => ["Missing a grant."],
}));

const PORTAL = "https://portal.test";
const STAFF = "https://admin.test";

function configure(origin: string | undefined, staff = STAFF) {
  vi.stubEnv("PORTAL_ORIGIN", origin);
  vi.stubEnv("PUBLIC_APP_URL", staff);
  clearEnvCache();
}

async function outcome(run: () => unknown) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
}

beforeEach(() => {
  vi.unstubAllEnvs();
  configure(PORTAL);
  connection.mockReset().mockImplementation(() => {
    throw new Error("touched the database");
  });
  vi.stubGlobal("fetch", () => {
    throw new Error("touched the network");
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("portalOrigin", () => {
  it.each([
    [PORTAL, PORTAL],
    [PORTAL + "/", PORTAL],
    ["https://portal.test:8443", "https://portal.test:8443"],
    ["http://portal.localhost:5173", "http://portal.localhost:5173"],
  ])("accepts %s", (value, expected) => {
    configure(value);
    expect(portalOrigin()).toBe(expected);
  });

  it.each([
    undefined,
    "",
    "portal.test",
    "http://portal.test",
    "https://portal.test/login",
    "https://user@portal.test",
    "https://admin.test",
    "https://admin.test:8443",
    "javascript:alert(1)",
  ])("throws and leaves the portal disabled for %s", (value) => {
    configure(value);
    expect(() => portalOrigin()).toThrow();
    expect(isPortalRequest(new Request("https://portal.test/portal"))).toBe(false);
    expect(isPortalRequest(new Request("https://admin.test/portal"))).toBe(false);
  });
});

it.each([undefined, "", "admin.test"])("requires a valid staff origin, not %s", (staff) => {
  configure(PORTAL, staff ?? "");
  if (staff === undefined) vi.stubEnv("PUBLIC_APP_URL", undefined);
  clearEnvCache();
  expect(() => portalOrigin()).toThrow("PUBLIC_APP_URL");
  expect(isPortalRequest(new Request(PORTAL + "/portal"))).toBe(false);
});

it("keeps emailed tokens in the fragment", () => {
  const link = new URL(portalLink("/portal/invite", "a+b/c"));
  expect(link.origin + link.pathname + link.search).toBe(PORTAL + "/portal/invite");
  expect(new URLSearchParams(link.hash.slice(1)).get("token")).toBe("a+b/c");
});

it.each([
  ["http://portal.test/", {}, true],
  ["http://PORTAL.test:3000/", {}, true],
  ["http://portal.test./", {}, true],
  ["http://web:3000/", { Host: "portal.test" }, true],
  ["http://web:3000/", { Host: "web:3000", "X-Forwarded-Host": "portal.test" }, true],
  ["http://web:3000/", { "X-Forwarded-Host": "web, portal.test:443" }, true],
  ["http://admin.test/", { Host: "admin.test" }, false],
  ["http://portal.test.evil.test/", {}, false],
  ["http://admin.test/?host=portal.test", { Origin: PORTAL }, false],
])("classifies %s with %o as portal: %s", (url, headers, expected) => {
  expect(isPortalRequest(new Request(url, { headers: headers as HeadersInit }))).toBe(expected);
});

it("routes documents by host", async () => {
  const visit = async (url: string) => {
    const result = await outcome(() => enforceDocumentHost(new Request(url)));
    return result instanceof Response
      ? result.headers.get("Location") ?? result.status
      : "allowed";
  };
  expect(await visit(PORTAL + "/")).toBe("/portal");
  for (const path of ["/portal", "/portal/login", "/v/account/board"])
    expect(await visit(PORTAL + path)).toBe("allowed");
  for (const path of ["/login", "/admin", "/orders", "/health", "/V/x", "/portals", "//portal"])
    expect(await visit(PORTAL + path)).toBe(404);
  for (const path of ["/", "/login", "/orders", "/v/account/board"])
    expect(await visit(STAFF + path)).toBe("allowed");
  for (const path of ["/portal", "/portal/login"]) expect(await visit(STAFF + path)).toBe(404);
});

it.each([
  ["/v/abc/jobs/25Z1?x=1", "/v/abc/jobs/25Z1?x=1"],
  ["/portal/invite", "/portal/invite"],
  ["/portal/invite?token=abc", "/portal/invite"],
  ["/portal/logout", null],
  ["/orders", null],
  ["/v/../orders", null],
  ["/v/%2e%2e/orders", null],
  ["//evil.test/v/", null],
  ["/\\evil.test/v/", null],
  ["/\t/evil.test/v/", null],
  ["https://evil.test/v/", null],
  ["javascript:alert(1)", null],
  [null, null],
])("return path %s becomes %s", (value, expected) => {
  expect(safePortalPath(value)).toBe(expected);
});

// Resource routes, actions and data requests bypass the root loader, so check
// every route directly. A new route fails here until it enforces its host.
type RouteModule = {
  loader?: (args: LoaderFunctionArgs) => unknown;
  action?: (args: ActionFunctionArgs) => unknown;
};
const modules = import.meta.glob<RouteModule>("../../routes/**/*.{ts,tsx}");
const entries = Object.entries(modules).map(
  ([path, load]) => [path.replace("../../routes/", ""), load] as const,
);
const params = { accountId: "a", orderNumber: "o", fileId: "f", "*": "s3/key" };

function calls(module: RouteModule, url: string) {
  const request = (method: string) =>
    new Request(url, {
      method,
      headers: { Origin: new URL(url).origin },
      body: method === "POST" ? new URLSearchParams({ intent: "x" }) : undefined,
    });
  return [
    module.loader && (() => module.loader!({ request: request("GET"), params, context: {} })),
    module.action && (() => module.action!({ request: request("POST"), params, context: {} })),
  ].filter((call) => !!call);
}

it("covers every route file", () => {
  const files = readdirSync("app/routes", { recursive: true, encoding: "utf8" });
  expect(entries).toHaveLength(files.filter((file) => /\.tsx?$/.test(file)).length);
});

it.each(entries.filter(([name]) => !/^(portal|v)\./.test(name)))(
  "refuses staff route %s on the portal host before doing any work",
  async (_name, load) => {
    for (const call of calls(await load(), PORTAL + "/anything"))
      expect(await outcome(call)).toMatchObject({ status: 404 });
    expect(connection).not.toHaveBeenCalled();
  },
  60_000,
);

it.each(entries.filter(([name]) => name.startsWith("portal.")))(
  "refuses portal route %s on the staff host before doing any work",
  async (_name, load) => {
    for (const call of calls(await load(), STAFF + "/portal"))
      expect(await outcome(call)).toMatchObject({ status: 404 });
    expect(connection).not.toHaveBeenCalled();
  },
  60_000,
);

it.each(entries.filter(([name]) => /^(portal|v)\./.test(name)))(
  "closes portal route %s before doing any work when the permission check fails",
  async (name, load) => {
    const { loader, action } = await load();
    // Signing out is the only exception, tested below.
    const closed = name === "portal.logout.ts" ? { loader } : { loader, action };
    for (const call of calls(closed, PORTAL + "/portal")) {
      const response = await outcome(call);
      expect(response).toMatchObject({ status: 503 });
      expect((response as Response).headers.get("Cache-Control")).toBe("private, no-store");
    }
    expect(connection).not.toHaveBeenCalled();
  },
  60_000,
);

describe("signing out while the permission check keeps the portal closed", () => {
  const COOKIE = "__Host-subtract-portal";
  const session = Buffer.from(
    JSON.stringify({
      access_token: "header.session.signature",
      refresh_token: "refresh",
      token_type: "bearer",
      expires_at: 4_000_000_000,
      user: { id: "lee" },
    }),
  ).toString("base64url");
  const auth = vi.fn<typeof fetch>();

  async function signOut(url = PORTAL, origin: string | undefined = PORTAL, method = "POST") {
    const { action } = await import("~/routes/portal.logout");
    const headers = new Headers({ Cookie: `${COOKIE}=base64-${session}` });
    if (origin) headers.set("Origin", origin);
    const body = new URLSearchParams({ next: "/portal/invite" });
    const request = new Request(url + "/portal/logout", { method, headers, body });
    return (await outcome(() => action({ request, params: {}, context: {} }))) as Response;
  }

  beforeEach(() => {
    vi.stubEnv("SUPABASE_URL", "https://auth.test");
    vi.stubEnv("SUPABASE_ANON_KEY", "anon");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service");
    for (const name of ["URL", "ANON_KEY", "SERVICE_ROLE_KEY"]) vi.stubEnv("PORTAL_SUPABASE_" + name, "");
    clearEnvCache();
    auth.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", auth);
  });

  it.each([204, 500])("clears the session without the database when Supabase answers %s", async (status) => {
    const { portalPermissionProblem } = await import("./readiness.server");
    expect(await portalPermissionProblem()).toContain("Missing a grant.");
    auth.mockResolvedValue(new Response(status === 204 ? null : "{}", { status }));

    const response = await signOut();
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/portal/invite");
    expect(response.headers.get("Clear-Site-Data")).toBe('"cache"');
    expect(response.headers.get("Set-Cookie")).toMatch(new RegExp(`^${COOKIE}=; Max-Age=0`));
    // This browser's session only.
    expect(auth).toHaveBeenCalledOnce();
    const [url, init] = auth.mock.calls[0];
    expect(String(url)).toBe("https://auth.test/auth/v1/logout?scope=local");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer header.session.signature");
    expect(connection).not.toHaveBeenCalled();
  });

  it.each([
    ["the staff host", 404, STAFF, STAFF],
    ["the staff host naming the portal", 404, STAFF, PORTAL],
    ["a staff page", 403, PORTAL, STAFF],
    ["another site", 403, PORTAL, "https://evil.test"],
    ["an unnamed origin", 403, PORTAL, ""],
    ["another method", 405, PORTAL, PORTAL, "PUT"],
  ])("refuses %s with %s and keeps the session", async (_name, status, url, origin, method?: string) => {
    const response = await signOut(url, origin, method);
    expect(response.status).toBe(status);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(auth).not.toHaveBeenCalled();
    expect(connection).not.toHaveBeenCalled();
  });
});
