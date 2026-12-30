import { beforeEach, expect, it, vi } from "vitest";
import type { VendorActor } from "~/lib/vendor-portal/gate.server";
import { testUuid } from "~/test/ids";
import { reserveJob } from "./reservations.server";

const { query, notify } = vi.hoisted(() => ({
  query: vi.fn(),
  notify: vi.fn(),
}));
vi.mock("~/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  const db = drizzle(query);
  return {
    db: Object.assign(db, {
      transaction: (work: (tx: typeof db) => unknown) => work(db),
    }),
  };
});
vi.mock("~/lib/portal/db.server", () => ({
  withPortalDatabase: (_user: string, _shop: string, work: () => unknown) =>
    work(),
}));
vi.mock("~/lib/action-item-discord.server", () => ({
  notifyNewActionItem: notify,
}));

const actor: VendorActor = {
  kind: "vendor",
  source: "staff",
  userId: "dev",
  email: "dev@example.org",
  vendorAccountId: testUuid(1),
};
const organization = testUuid(2);
const hold = testUuid(3);

/** Answers each query in turn, and returns the table each lock was taken on. */
function answer(...results: unknown[][][]) {
  for (const rows of results) query.mockResolvedValueOnce({ rows });
}
function locks() {
  return query.mock.calls
    .map(([text]) => String(text))
    .filter((text) => / for (update|share)/.test(text))
    .map(
      (text) =>
        / for \w+ of "(\w+)"/.exec(text)?.[1] ??
        / from "(\w+)"/.exec(text)?.[1],
    );
}

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
  notify.mockReset();
});

it("locks the organization and account before the order in the Dev preview", async () => {
  answer([[organization]], [["Shop A"]], [[42]], [], [], [[hold]]);
  expect(await reserveJob(actor, "SO-1")).toBe(true);
  expect(locks()).toEqual(["organizations", "accounts", "orders"]);
  // Only counts if the account is still in the organization that was locked.
  expect(query.mock.calls[1][1]).toContain(organization);
  expect(notify).toHaveBeenCalledExactlyOnceWith(hold);
});

it("leaves the job alone when a merge moved the shop first", async () => {
  answer([[organization]], [], [[42]]);
  expect(await reserveJob(actor, "SO-1")).toBe(false);
  expect(query.mock.calls.some(([text]) => /^insert/.test(text))).toBe(false);
});

it("locks only the order for a portal member, whose access check holds the rest", async () => {
  answer([["Shop A"]], [[42]], [], [], [[hold]]);
  expect(await reserveJob({ ...actor, source: "portal" }, "SO-1")).toBe(true);
  expect(locks()).toEqual(["orders"]);
});
