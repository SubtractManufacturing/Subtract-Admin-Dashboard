import { expect, it, vi } from "vitest";
import { testUuid } from "~/test/ids";
import { jobEvidence } from "./evidence.server";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("~/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: drizzle(query) };
});

// Staff can only use the events, and the portal role can only use the view.
it("ignores proof older than the latest assignment for staff and the portal", async () => {
  query.mockResolvedValue({ rows: [] });
  await jobEvidence([1], testUuid(1));
  const text = query.mock.calls[0][0].replace(/\s+/g, " ");
  expect(text).toContain("not exists (select 1 from event_logs later");
  expect(text).toContain(
    'not exists (select 1 from "portal_order_changes" where "portal_order_changes"."entity_id"="event_logs"."entity_id"',
  );
  expect(text).toContain(
    '"portal_order_changes"."created_at" > "event_logs"."created_at"',
  );
});
