import { beforeEach, expect, it, vi } from "vitest";
import { testUuid } from "~/test/ids";
import { requireVendorPortal } from "./gate.server";

const mocks = vi.hoisted(() => ({
  requireStaff: vi.fn(),
  requirePortalIdentity: vi.fn(),
  requireActiveMembership: vi.fn(),
  isPortalRequest: vi.fn(),
  select: vi.fn(),
}));
vi.mock("~/lib/auth.server", () => ({ requireStaff: mocks.requireStaff }));
vi.mock("~/lib/portal/auth.server", () => ({
  requirePortalIdentity: mocks.requirePortalIdentity,
}));
vi.mock("~/lib/portal/memberships.server", () => ({
  requireActiveMembership: mocks.requireActiveMembership,
}));
vi.mock("~/lib/portal/origin.server", () => ({
  isPortalRequest: mocks.isPortalRequest,
}));
vi.mock("~/lib/portal/db.server", () => ({ withPortalDatabase: vi.fn() }));
vi.mock("~/lib/db", () => ({ db: { select: mocks.select } }));

const shop = testUuid(1);
const request = new Request("https://portal.test/v/" + shop);
const vendorMembership = { accountId: shop, name: "Shop A", type: "vendor" };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.isPortalRequest.mockReturnValue(true);
  mocks.requirePortalIdentity.mockImplementation(async () => ({
    userId: "member",
    email: "lee@example.org",
    name: "Lee",
    headers: new Headers({ "Set-Cookie": "refreshed=1" }),
    memberships: [vendorMembership],
  }));
  mocks.requireActiveMembership.mockResolvedValue(vendorMembership);
});

it("builds a portal actor from the session and live membership", async () => {
  const gate = await requireVendorPortal(request, shop);
  expect(gate).toMatchObject({
    source: "portal",
    vendor: { id: shop, name: "Shop A" },
    profile: { name: "Lee", email: "lee@example.org" },
    actor: {
      kind: "vendor",
      source: "portal",
      userId: "member",
      email: "lee@example.org",
      vendorAccountId: shop,
    },
  });
  expect(gate.headers.get("Set-Cookie")).toBe("refreshed=1");
  expect(gate.headers.get("Cache-Control")).toBe("private, no-store");
  expect(mocks.requireActiveMembership).toHaveBeenCalledWith("member", shop);
  // The staff session and preview are never consulted on the portal host.
  expect(mocks.requireStaff).not.toHaveBeenCalled();
});

it.each([
  { others: [], canSwitchAccount: false },
  {
    others: [
      { accountId: testUuid(2), name: "Private Buyer", type: "customer" },
    ],
    canSwitchAccount: true,
  },
])(
  "sends only whether the member can switch: $canSwitchAccount",
  async ({ others, canSwitchAccount }) => {
    mocks.requirePortalIdentity.mockResolvedValue({
      userId: "member",
      email: "lee@example.org",
      name: "Lee",
      headers: new Headers(),
      memberships: [vendorMembership, ...others],
    });
    const { profile } = await requireVendorPortal(request, shop);
    expect(profile).toEqual({
      name: "Lee",
      email: "lee@example.org",
      canSwitchAccount,
    });
    // The selected account still gets its own access check.
    expect(mocks.requireActiveMembership).toHaveBeenCalledWith("member", shop);
  },
);

it("reads the membership again on every request", async () => {
  await requireVendorPortal(request, shop);
  mocks.requireActiveMembership.mockRejectedValueOnce(
    new Response("Forbidden", { status: 403 }),
  );
  await expect(requireVendorPortal(request, shop)).rejects.toMatchObject({
    status: 403,
  });
});

it.each(["revoked", "customer membership", "missing account id"])(
  "refuses a %s the same way and keeps the refreshed session",
  async (reason) => {
    if (reason === "customer membership")
      mocks.requireActiveMembership.mockResolvedValue({
        accountId: shop,
        name: "Shop A",
        type: "customer",
      });
    else
      mocks.requireActiveMembership.mockRejectedValue(
        new Response("Forbidden", { status: 403 }),
      );
    const refused: Response = await requireVendorPortal(
      request,
      reason === "missing account id" ? undefined : shop,
    ).then(
      () => expect.unreachable(),
      (error) => error,
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe("Access unavailable");
    expect(Object.fromEntries(refused.headers)).toMatchObject({
      "cache-control": "private, no-store",
      "clear-site-data": '"cache"',
      "set-cookie": "refreshed=1",
    });
  },
);

it("does not turn a database failure into a refusal", async () => {
  mocks.requireActiveMembership.mockRejectedValue(new Error("database down"));
  await expect(requireVendorPortal(request, shop)).rejects.toThrow(
    "database down",
  );
});

it("passes sign-in redirects through before checking any account", async () => {
  mocks.requirePortalIdentity.mockRejectedValue(
    new Response(null, { status: 302 }),
  );
  await expect(requireVendorPortal(request, shop)).rejects.toMatchObject({
    status: 302,
  });
  expect(mocks.requireActiveMembership).not.toHaveBeenCalled();
});

it("only accepts the Dev preview on the staff host", async () => {
  mocks.isPortalRequest.mockReturnValue(false);
  const staff = (role: string) =>
    mocks.requireStaff.mockResolvedValue({
      actor: { kind: "staff", userId: "dev", email: "", name: null, role },
      userDetails: { name: " Alex ", email: "alex@example.org" },
      headers: new Headers(),
    });
  mocks.select.mockReturnValue({
    from: () => ({
      innerJoin: () => ({ where: async () => [{ id: shop, name: "Shop A" }] }),
    }),
  });
  staff("Admin");
  await expect(requireVendorPortal(request, shop)).rejects.toMatchObject({
    status: 404,
  });
  staff("Dev");
  const { actor, profile } = await requireVendorPortal(request, shop);
  expect(actor).toMatchObject({ source: "staff", userId: "dev" });
  expect(profile).toEqual({ name: "Alex", email: "alex@example.org" });
  expect(mocks.requirePortalIdentity).not.toHaveBeenCalled();
});
