import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inArray } from "drizzle-orm";
import { db } from "./db";
import { actionItems } from "./db/schema";
import { action, loader } from "~/routes/_protected.admin.action-items";
import { notifyNewActionItem } from "./action-item-discord.server";
import * as settings from "./developerSettings";
import * as env from "./env.server";

vi.mock("./auth.server", () => ({
  requireStaff: async (request: Request) => ({
    headers: new Headers(),
    userDetails: { role: request.headers.get("role"), id: "staff" },
  }),
  withAuthHeaders: (response: Response) => response,
}));

const hook = "https://discord.com/api/webhooks/123456789012345678/test-secret";
const site = "https://staff.example.org";
const endpoint = site + "/admin/action-items";
const send = vi.fn<typeof fetch>();
let saved: string | null;
let board: string | null;

beforeEach(() => {
  saved = null;
  board = null;
  vi.stubGlobal(
    "fetch",
    send.mockReset().mockResolvedValue(new Response(null, { status: 204 })),
  );
  const original = env.getEnv;
  vi.spyOn(env, "getEnv").mockImplementation((key) =>
    key === "PUBLIC_APP_URL" ? site : original(key),
  );
  vi.spyOn(settings, "getDeveloperSetting").mockImplementation(async (key) =>
    key === settings.JOB_BOARD_SETTINGS.WEBHOOK_URL ? board : saved,
  );
  vi.spyOn(settings, "setDeveloperSetting").mockImplementation(
    async (key, value) => {
      expect(key).toBe(settings.ACTION_ITEM_SETTINGS.DISCORD_WEBHOOK_URL);
      saved = value;
      return true;
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function post(intent: string, webhookUrl = "", role = "Admin", origin = site) {
  return action({
    request: new Request(endpoint, {
      method: "POST",
      headers: { role, Origin: origin },
      body: new URLSearchParams({ intent, webhookUrl }),
    }),
    context: {},
    params: {},
  });
}

it("keeps the webhook private and only tests the saved staff webhook", async () => {
  await expect(post("save", hook, "User")).rejects.toMatchObject({
    status: 302,
  });
  expect(
    (await post("save", hook, "Admin", "https://other.example.org")).status,
  ).toBe(403);
  expect(
    (await post("save", "https://example.org/api/webhooks/123/token")).status,
  ).toBe(400);
  board = hook;
  expect((await post("save", hook + "?wait=true")).status).toBe(400);
  board = null;
  expect((await post("save", hook, "Dev")).status).toBe(200);
  const response = await loader({
    request: new Request(endpoint, { headers: { role: "Admin" } }),
    params: {},
    context: {},
  });
  expect(await response.json()).toEqual({ configured: true });
  expect(send).not.toHaveBeenCalled();
  expect((await post("test")).status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  expect(String(send.mock.calls[0][0])).toBe(hook);
  board = hook;
  expect((await post("test")).status).toBe(400);
  expect((await post("remove")).status).toBe(200);
  expect(saved).toBeNull();
  expect((await post("test")).status).toBe(400);
  expect(send).toHaveBeenCalledTimes(1);
});

it("links to active items without sending customer email, keys, error text or tokens", async () => {
  const rows = await db
    .insert(actionItems)
    .values([
      {
        type: "customer_match_review",
        title: "Review Customer match for Q-123",
        description: "private@example.org",
      },
      {
        type: "rfq_import_failure",
        title: "RFQ import failed: private/key",
        description: "private error",
      },
      {
        type: "customer_match_review",
        status: "resolved",
        title: "Old",
        description: "Closed",
      },
    ])
    .returning({ id: actionItems.id });
  try {
    await notifyNewActionItem(rows[0].id);
    expect(send).not.toHaveBeenCalled();
    saved = hook;
    for (const row of rows) await notifyNewActionItem(row.id);
    expect(send).toHaveBeenCalledTimes(2);
    for (const [i, [, options]] of send.mock.calls.entries()) {
      expect(options).toMatchObject({ method: "POST", redirect: "error" });
      const raw = String(options?.body);
      expect(raw).not.toMatch(/private|test-secret/);
      expect(JSON.parse(raw)).toMatchObject({
        allowed_mentions: { parse: [] },
        embeds: [
          {
            title: i ? "RFQ import failed" : "Review Customer match for Q-123",
            url: site + "/ActionItems#item-" + rows[i].id,
          },
        ],
      });
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error(hook));
    await expect(notifyNewActionItem(rows[0].id)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain("test-secret");
  } finally {
    await db.delete(actionItems).where(
      inArray(
        actionItems.id,
        rows.map((row) => row.id),
      ),
    );
  }
});
