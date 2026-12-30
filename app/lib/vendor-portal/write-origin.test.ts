import { afterEach, describe, expect, it, vi } from "vitest";
import { action as job } from "~/routes/v.$accountId.jobs.$orderNumber";
import { action as feedback } from "~/routes/v.$accountId.jobs.$orderNumber_.feedback";
import { action as notifications } from "~/routes/v.$accountId.notifications";
import { action as reply } from "~/routes/_protected.ActionItems";
import { action as settings } from "~/routes/_protected.admin.action-items";
import { clearEnvCache } from "~/lib/env.server";
import { handleOrderAction } from "~/lib/order-detail/action.server";
import { testUuid } from "~/test/ids";

// Exercise Remix's request handling without sessions, database or external I/O.
vi.mock("~/lib/auth.server", () => {
  const session = async () => ({
    user: { id: "staff" },
    userDetails: { id: "staff", role: "Admin" },
    headers: new Headers(),
  });
  return {
    requireAuth: session,
    requireStaff: session,
    withAuthHeaders: (response: Response) => response,
  };
});
vi.mock("./gate.server", () => ({
  requireVendorPortal: async () => ({
    actor: { vendorAccountId: "shop" },
    headers: new Headers(),
  }),
  notFound: () => {
    throw new Response(null, { status: 404 });
  },
}));
vi.mock("./jobs.server", () => ({}));
vi.mock("./details.server", () => ({}));
vi.mock("./progress.server", () => ({ advanceJob: async () => new Response() }));
vi.mock("./uploads.server", () => ({ uploadJobDocuments: async () => new Response() }));
vi.mock("./feedback.server", () => ({ submitFeedback: async () => ({ ok: true }) }));
vi.mock("./updates.server", () => ({
  reportJob: async () => new Response(),
  markRead: async () => {},
  replyToReport: async () => true,
}));
vi.mock("~/lib/job-board/reservations.server", () => ({ reserveJob: async () => true }));
vi.mock("~/lib/action-items.server", () => ({}));
vi.mock("~/lib/action-item-discord.server", () => ({
  saveActionItemDiscord: async () => ({ ok: true }),
}));
vi.mock("~/lib/orders", () => ({
  getOrderByNumberWithAttachments: async () => ({
    id: 1,
    orderNumber: "SO-1",
    status: "Waiting_For_Shop_Selection",
  }),
}));
vi.mock("~/lib/part-asset-admin.server", () => ({ tryPartAssetAdminAction: async () => null }));
vi.mock("~/lib/order-detail/deps.server", async () => ({
  createOrderDeps: (await import("~/lib/order-detail/test-support")).fakeOrderDeps,
}));

const decision = { reservationId: testUuid(1), vendorId: testUuid(2) };
const writes = [
  ["Dibs", job, { intent: "dibs" }, 303, 404],
  ["progress", job, { intent: "advance" }, 200, 404],
  ["report", job, { intent: "report" }, 200, 404],
  ["upload", job, new FormData(), 200, 404],
  ["notification", notifications, { markRead: "notice" }, 200, 404],
  ["feedback", feedback, { comment: "More time" }, 200, 403],
  ["reply", reply, { intent: "reply", actionItemId: "item", reply: "OK" }, 302, 403],
  ["webhook", settings, { intent: "remove" }, 200, 403],
  ["approve", handleOrderAction, { intent: "assignShop", ...decision }, 302, 403],
  ["release", handleOrderAction, { intent: "releaseDibs", ...decision }, 200, 403],
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
  clearEnvCache();
});

it.each(writes)(
  "%s accepts proxied HTTPS and rejects foreign or missing origins",
  async (_name, action, fields, success, rejected) => {
    async function submit(origin?: string) {
      const headers = new Headers({ Host: "portal.test", "X-Forwarded-Proto": "https" });
      if (origin) headers.set("Origin", origin);
      try {
        return await action({
          request: new Request("http://portal.test/", {
            method: "POST",
            headers,
            body: fields instanceof FormData ? fields : new URLSearchParams(fields),
          }),
          params: { accountId: "shop", orderNumber: "SO-1", orderId: "SO-1" },
          context: {},
        });
      } catch (error) {
        if (error instanceof Response) return error;
        throw error;
      }
    }
    expect((await submit("https://portal.test")).status).toBe(success);
    expect((await submit("https://other.test")).status).toBe(rejected);
    expect((await submit()).status).toBe(rejected);
  },
);

describe("with the portal enabled", () => {
  async function submit(
    action: (typeof writes)[number][1],
    fields: FormData | Record<string, string>,
    url: string,
    sent: Record<string, string>,
  ) {
    vi.stubEnv("PORTAL_ORIGIN", "https://portal.test");
    vi.stubEnv("PUBLIC_APP_URL", "https://staff.test");
    clearEnvCache();
    try {
      return await action({
        request: new Request(url, {
          method: "POST",
          headers: sent,
          body: fields instanceof FormData ? fields : new URLSearchParams(fields),
        }),
        params: { accountId: "shop", orderNumber: "SO-1" },
        context: {},
      });
    } catch (error) {
      if (error instanceof Response) return error;
      throw error;
    }
  }
  const vendorWrites = writes.slice(0, 6);

  it.each(vendorWrites)(
    "%s from the portal needs exactly the configured origin",
    async (_name, action, fields, success, rejected) => {
      const portal = "https://portal.test";
      const post = async (url: string, sent: Record<string, string>) =>
        (await submit(action, fields, url, sent)).status;
      expect(await post(portal, { Host: "portal.test", Origin: portal })).toBe(success);
      // A proxy may rewrite the host, port and scheme.
      expect(
        await post("http://app:3000", { "X-Forwarded-Host": "portal.test", Origin: portal }),
      ).toBe(success);
      for (const Origin of [
        "https://staff.test",
        "http://portal.test",
        "https://portal.test:8443",
        "https://portal.test.",
        "https://portal.test/",
        "null",
      ])
        expect(await post(portal, { Host: "portal.test", Origin }), Origin).toBe(rejected);
      expect(await post(portal, { Host: "portal.test" })).toBe(rejected);
      // Matching the request's own port isn't enough.
      expect(
        await post(portal + ":8443", {
          Host: "portal.test:8443",
          Origin: portal + ":8443",
        }),
      ).toBe(rejected);
    },
  );

  it.each(vendorWrites)(
    "%s from the Dev preview still needs the staff site's origin",
    async (_name, action, fields, success, rejected) => {
      const staff = "https://staff.test";
      for (const [Origin, status] of [
        [staff, success],
        ["https://portal.test", rejected],
      ] as const)
        expect(
          (await submit(action, fields, staff, { Host: "staff.test", Origin })).status,
        ).toBe(status);
    },
  );
});
