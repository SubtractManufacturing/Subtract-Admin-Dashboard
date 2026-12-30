import {
  createRequestHandler,
  installGlobals,
  type ServerBuild,
} from "@remix-run/node";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { headers as pageHeaders } from "~/components/vendor-portal/shell";
import { withPortalDatabase } from "~/lib/portal/db.server";
import { testUuid } from "~/test/ids";
import { inShop, keepSession } from "./access.server";
import type { VendorActor } from "./gate.server";

vi.mock("~/lib/portal/db.server", () => ({ withPortalDatabase: vi.fn() }));
vi.mock("~/lib/db", () => ({ db: {} }));

const cookies = ["session.0=new; Path=/; HttpOnly", "session.1=new; Path=/"];

/** A request whose session was refreshed, that then loses access midway. */
function endedRequest() {
  const actor: VendorActor = {
    kind: "vendor",
    source: "portal",
    userId: "member",
    email: "lee@example.org",
    vendorAccountId: testUuid(1),
  };
  const headers = new Headers();
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  keepSession(actor, headers);
  // A file response names its file before access is confirmed again.
  headers.set("Content-Type", "application/pdf");
  headers.set("Content-Disposition", 'attachment; filename="private.pdf"');
  return actor;
}
async function refuse(actor: VendorActor): Promise<Response> {
  try {
    await inShop(actor, async () => {});
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  throw new Error("Expected a refusal");
}
function setCookies(headers: Headers) {
  return [...headers]
    .filter(([name]) => name.toLowerCase() === "set-cookie")
    .map(([, value]) => value);
}

beforeEach(() => {
  vi.mocked(withPortalDatabase).mockImplementation(async () => {
    throw new Response("Forbidden", { status: 403 });
  });
});
afterEach(() => vi.unstubAllGlobals());

// remix-serve replaces these globals with its own, which lack getSetCookie.
it.each(["native", "remix-serve"])(
  "keeps only the refreshed session when access ends midway, with %s globals",
  async (globals) => {
    if (globals === "remix-serve") {
      for (const name of [
        "File",
        "Headers",
        "Request",
        "Response",
        "fetch",
        "FormData",
      ] as const)
        vi.stubGlobal(name, globalThis[name]);
      installGlobals();
      expect("getSetCookie" in new Headers()).toBe(false);
    }
    const actor = endedRequest();
    const refused = await refuse(actor);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe("Access unavailable");
    expect(setCookies(refused.headers)).toEqual(cookies);
    expect(refused.headers.get("Clear-Site-Data")).toBe('"cache"');
    expect(refused.headers.get("Cache-Control")).toBe("private, no-store");
    expect(refused.headers.get("Content-Disposition")).toBeNull();
    expect(refused.headers.get("Content-Type")).not.toContain("pdf");
    // The session never travels with the actor.
    expect(JSON.stringify(actor)).not.toContain("session");
  },
);

it("does not give one request another's session", async () => {
  const actor = endedRequest();
  expect(setCookies((await refuse({ ...actor })).headers)).toEqual([]);
});

it("does not turn a database failure into a refusal", async () => {
  vi.mocked(withPortalDatabase).mockRejectedValue(new Error("database down"));
  await expect(refuse(endedRequest())).rejects.toThrow("database down");
});

it("sends the session and cache clearing on a full page load too", async () => {
  const page = { default: () => null, ErrorBoundary: () => null };
  const handle = createRequestHandler({
    entry: {
      module: {
        default: (_request: Request, status: number, headers: Headers) =>
          new Response("page", { status, headers }),
      },
    },
    routes: {
      root: { id: "root", path: "", module: { default: () => null } },
      page: {
        id: "page",
        parentId: "root",
        path: "v",
        module: {
          ...page,
          headers: pageHeaders,
          loader: () => inShop(endedRequest(), async () => null),
        },
      },
    },
    assets: { routes: {}, entry: {}, version: "1", url: "" },
    future: {},
    publicPath: "/",
    assetsBuildDirectory: "",
    isSpaMode: false,
  } as unknown as ServerBuild);
  const response = await handle(new Request("https://portal.test/v"));
  expect(response.status).toBe(403);
  expect(setCookies(response.headers)).toEqual(cookies);
  expect(response.headers.get("Clear-Site-Data")).toBe('"cache"');
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
});
