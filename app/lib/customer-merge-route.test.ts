import { expect, it, vi } from "vitest";
import { previewMerge } from "~/lib/customer-merge.server";
import { canUserAccessAdminConsole } from "~/lib/featureFlags";
import { loader } from "~/routes/_protected.customers.merge";
import { testUuid } from "~/test/ids";

const role = vi.hoisted(() => ({ current: "Admin" }));
vi.mock("~/lib/auth.server", () => ({
  requireAuth: async () => ({ actor: { kind: "staff", role: role.current }, headers: new Headers() }),
  withAuthHeaders: (response: Response) => response,
}));
vi.mock("~/lib/organizations/gate.server", () => ({ requireUnlocked: async () => {} }));
vi.mock("~/lib/featureFlags", () => ({ canUserAccessAdminConsole: vi.fn() }));
vi.mock("~/lib/customer-merge.server", () => ({ previewMerge: vi.fn(async () => ({})) }));
vi.mock("~/lib/customers", () => ({}));
vi.mock("~/lib/vendors", () => ({}));

const preview = () =>
  loader({
    request: new Request(
      `http://localhost/customers/merge?preview=organization&survivor=${testUuid(1)}&merged=${testUuid(2)}`,
    ),
    params: {},
    context: {},
  });

it.each([true, false])("asks for portal details only with portal administration (%s)", async (allowed) => {
  vi.mocked(canUserAccessAdminConsole).mockResolvedValue(allowed);
  await preview();
  expect(canUserAccessAdminConsole).toHaveBeenLastCalledWith("Admin");
  expect(previewMerge).toHaveBeenLastCalledWith(
    { survivorId: testUuid(1), mergedId: testUuid(2) },
    { portalAccess: allowed },
  );
});

it("refuses regular staff before previewing anything", async () => {
  vi.mocked(previewMerge).mockClear();
  role.current = "User";
  await expect(preview()).rejects.toMatchObject({ status: 403 });
  expect(previewMerge).not.toHaveBeenCalled();
});
