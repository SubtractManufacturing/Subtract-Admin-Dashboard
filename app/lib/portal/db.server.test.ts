import { beforeEach, expect, it, vi } from "vitest";
import { withPortalDatabase } from "./db.server";

const { execute, member } = vi.hoisted(() => ({ execute: vi.fn(), member: vi.fn() }));
vi.mock("~/lib/db/client", () => ({
  runScoped: async (
    prepare: (tx: unknown) => Promise<void>,
    work: () => Promise<unknown>,
  ) => {
    await prepare({ execute });
    return work();
  },
}));
vi.mock("./memberships.server", () => ({ requireActiveMembership: member }));

beforeEach(() => {
  vi.resetAllMocks();
  member.mockResolvedValue({ type: "vendor" });
});

it.each([[[{ ok: false }]], [[{ ok: null }]], [[]]])(
  "runs nothing when Postgres would skip row security: %j",
  async (check) => {
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce(check);
    const work = vi.fn();
    await expect(withPortalDatabase("user", "shop", work)).rejects.toThrow(
      "row security is not active",
    );
    expect(work).not.toHaveBeenCalled();
  },
);

it("refuses customer members before switching role", async () => {
  member.mockResolvedValue({ type: "customer" });
  const work = vi.fn();
  await expect(withPortalDatabase("user", "shop", work)).rejects.toMatchObject({ status: 403 });
  expect(execute).not.toHaveBeenCalled();
  expect(work).not.toHaveBeenCalled();
});
