/** Admin console pages and flags that change app-wide settings, and the secrets they hold. */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, {
    STRIPE_SECRET_KEY: "sk_test_never_in_a_browser",
    POSTMARK_SERVER_TOKEN: "postmark-never-in-a-browser",
    RFQ_WEBHOOK_SECRET: "rfq-secret-never-in-a-browser",
    CONVERSION_API_URL: "http://conversion.test",
  });
});

import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { http, HttpResponse } from "msw";

import { db } from "~/lib/db";
import { developerSettings, featureFlags, rfqImportLedger } from "~/lib/db/schema";
import {
  DATA_RETENTION_SETTINGS,
  DEV_SETTINGS,
  getDeveloperSetting,
  JOB_BOARD_SETTINGS,
  RFQ_INTAKE_SETTINGS,
  STRIPE_SETTINGS,
} from "~/lib/developerSettings";
import { FEATURE_FLAGS } from "~/lib/featureFlags";
import { QUEUES } from "~/lib/queue/types";
import * as consoleLayout from "~/routes/_protected.admin";
import * as consoleHome from "~/routes/_protected.admin._index";
import * as retention from "~/routes/_protected.admin.data-retention";
import * as adminEmail from "~/routes/_protected.admin.email";
import * as jobBoard from "~/routes/_protected.admin.job-board";
import * as rfqIntake from "~/routes/_protected.admin.rfq-intake";
import * as stripe from "~/routes/_protected.admin.stripe";
import * as usersIndex from "~/routes/_protected.admin.users._index";
import * as shell from "~/routes/_protected+/_layout";
import * as settings from "~/routes/_protected.settings";
import { staffDirectory } from "~/test/auth-staff";
import { ownFeatureFlags } from "~/test/feature-flags";
import { mockServices } from "~/test/mocks/server";
import type { TestUser } from "~/test/mocks/users";
import { useQueue as testQueue } from "~/test/queue-harness";
import { newSubmission, rfqSubmissions } from "~/test/rfq-fixtures";
import { callAction, callLoader } from "~/test/route-harness";
import { ownDeveloperSettings } from "~/test/services-settings";
import { storedText } from "~/test/route-records";

const services = mockServices();
const staff = staffDirectory(services);
const flags = ownFeatureFlags();
const submissions = rfqSubmissions();
const queue = testQueue(QUEUES.RFQ_IMPORT);
ownDeveloperSettings([
  ...Object.values(DATA_RETENTION_SETTINGS),
  ...Object.values(DEV_SETTINGS),
  ...Object.values(JOB_BOARD_SETTINGS),
  ...Object.values(STRIPE_SETTINGS),
  RFQ_INTAKE_SETTINGS.OUTBOUND_WEBHOOK_URL,
]);

let user: TestUser;
let admin: TestUser;
let dev: TestUser;
beforeAll(async () => {
  user = await staff.add();
  admin = await staff.add({ role: "Admin" });
  dev = await staff.add({ role: "Dev" });
});
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await flags.set(FEATURE_FLAGS.ADMIN_CONSOLE_ACCESS, true);
  await flags.set(FEATURE_FLAGS.STRIPE_PAYMENT_LINKS, true);
  await flags.set(FEATURE_FLAGS.OUTBOUND_EMAIL_ENABLED, true);
});

type Loader = Parameters<typeof callLoader>[0];
type Action = Parameters<typeof callAction>[0];
const open = (loader: Loader, as: TestUser, query = "") =>
  callLoader(loader, `/admin${query}`, { headers: staff.as(as) });
const save = (action: Action, as: TestUser, form: Record<string, string | File>) =>
  callAction(action, "/admin", { headers: staff.as(as), form });
const flagRow = async (key: string) =>
  (await db.select().from(featureFlags).where(eq(featureFlags.key, key)))[0];

const DISCORD_URL = "https://discord.com/api/webhooks/123456789012345678/discord-token-never-in-a-browser";
const RECEIVER_URL = "https://hooks.example.com/rfq?key=receiver-key-never-in-a-browser";

describe("job board webhook", () => {
  it("is saved without ever showing the token again", async () => {
    const saved = await save(jobBoard.action, admin, { intent: "updateWebhook", webhookUrl: ` ${DISCORD_URL} ` });
    expect(await saved.json()).toEqual({ ok: true, message: "Webhook saved." });
    expect(await getDeveloperSetting(JOB_BOARD_SETTINGS.WEBHOOK_URL)).toBe(DISCORD_URL);
    expect(await (await open(jobBoard.loader, admin)).json()).toEqual({ webhookConfigured: true, notifyRoleId: null });
  });

  it.each(["https://evil.example/api/webhooks/1/x", "http://discord.com/api/webhooks/1/x", "nonsense"])(
    "keeps the old address when given %s",
    async (webhookUrl) => {
      await save(jobBoard.action, admin, { intent: "updateWebhook", webhookUrl: DISCORD_URL });
      expect((await save(jobBoard.action, admin, { intent: "updateWebhook", webhookUrl })).status).toBe(400);
      expect(await getDeveloperSetting(JOB_BOARD_SETTINGS.WEBHOOK_URL)).toBe(DISCORD_URL);
    },
  );

  it("saves and clears the role to notify, separately from the webhook", async () => {
    await save(jobBoard.action, admin, { intent: "updateWebhook", webhookUrl: DISCORD_URL });
    await save(jobBoard.action, admin, { intent: "updateNotifyRole", notifyRoleId: "123456789012345678" });
    expect((await save(jobBoard.action, admin, { intent: "updateNotifyRole", notifyRoleId: "@everyone" })).status).toBe(400);
    expect(await (await open(jobBoard.loader, admin)).json()).toEqual({
      webhookConfigured: true, notifyRoleId: "123456789012345678",
    });
    await save(jobBoard.action, admin, { intent: "clearNotifyRole" });
    expect(await (await open(jobBoard.loader, admin)).json()).toEqual({ webhookConfigured: true, notifyRoleId: null });
    await save(jobBoard.action, admin, { intent: "clearWebhook" });
    expect(await (await open(jobBoard.loader, admin)).json()).toEqual({ webhookConfigured: false, notifyRoleId: null });
  });

  it("does nothing for an unknown action", async () => {
    expect((await save(jobBoard.action, admin, { intent: "delete" })).status).toBe(400);
  });
});

describe("RFQ intake", () => {
  const receive = (status: number) => {
    const received = vi.fn();
    services.use(
      http.post("https://hooks.example.com/rfq", async ({ request }) => {
        received(new URL(request.url).search, await request.json());
        return new HttpResponse(null, { status });
      }),
    );
    return received;
  };

  it("saves the outbound webhook and answers with its host only", async () => {
    const response = await save(rfqIntake.action, admin, { intent: "saveWebhook", webhookUrl: RECEIVER_URL });
    expect(await response.json()).toMatchObject({ ok: true, message: "Webhook saved as https://hooks.example.com." });
    expect((await (await open(rfqIntake.loader, admin)).json()).webhook).toEqual({
      configured: true, maskedUrl: "https://hooks.example.com",
    });
    const [row] = await db.select().from(developerSettings).where(eq(developerSettings.key, RFQ_INTAKE_SETTINGS.OUTBOUND_WEBHOOK_URL));
    expect(row).toMatchObject({ value: RECEIVER_URL, updatedBy: admin.email });

    await save(rfqIntake.action, admin, { intent: "saveWebhook", webhookUrl: "" });
    expect((await (await open(rfqIntake.loader, admin)).json()).webhook.configured).toBe(false);
  });

  it("sends the test event to the saved address, or to the one being typed", async () => {
    const received = receive(204);
    await save(rfqIntake.action, admin, { intent: "saveWebhook", webhookUrl: RECEIVER_URL });
    expect((await save(rfqIntake.action, admin, { intent: "testWebhook" })).status).toBe(200);
    await save(rfqIntake.action, admin, { intent: "testWebhook", webhookUrl: "https://hooks.example.com/rfq?key=draft" });
    expect(received.mock.calls.map(([search]) => search)).toEqual([new URL(RECEIVER_URL).search, "?key=draft"]);
    expect(received.mock.calls[0][1]).toMatchObject({ event: "rfq.test", data: { test: true } });
  });

  it("reports what the receiver answered", async () => {
    receive(500);
    const response = await save(rfqIntake.action, admin, { intent: "testWebhook", webhookUrl: RECEIVER_URL });
    expect(response.status).toBe(400);
    expect((await response.json()).message).toBe("HTTP 500: Receiver returned HTTP 500");
  });

  it("asks for an address when none is saved", async () => {
    await save(rfqIntake.action, admin, { intent: "saveWebhook", webhookUrl: "" });
    const response = await save(rfqIntake.action, admin, { intent: "testWebhook" });
    expect((await response.json()).message).toBe("Enter or save a webhook URL first");
  });

  it("tests a saved webhook with a password in its URL without showing the password", async () => {
    await save(rfqIntake.action, admin, {
      intent: "saveWebhook", webhookUrl: "https://intake:receiver-key-never-in-a-browser@hooks.example.com/rfq",
    });
    const received = receive(204);
    const response = await save(rfqIntake.action, admin, { intent: "testWebhook" });
    expect(received).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("receiver-key-never-in-a-browser");
  });

  it("lists submissions by status and retries only those that stopped", async () => {
    const [failed, done] = [submissions.track(newSubmission()), submissions.track(newSubmission())];
    await db.insert(rfqImportLedger).values([
      { ...failed, status: "permanent_failure", attemptCount: 5, errorDetail: "manifest missing" },
      { ...done, status: "completed" },
    ]);
    const listed = async (status: string) =>
      ((await (await open(rfqIntake.loader, admin, `?status=${status}`)).json()).submissions.rows as Array<{ receiptKey: string; canRetry: boolean }>)
        .filter(({ receiptKey }) => [failed.receiptKey, done.receiptKey].includes(receiptKey))
        .map(({ receiptKey, canRetry }) => [receiptKey, canRetry]);
    expect(await listed("failed")).toEqual([[failed.receiptKey, true]]);
    expect(await listed("completed")).toEqual([[done.receiptKey, false]]);

    const retry = (receiptKey: string) => save(rfqIntake.action, admin, { intent: "retry", receiptKey });
    expect((await retry(failed.receiptKey)).status).toBe(200);
    expect((await queue.jobs(QUEUES.RFQ_IMPORT)).map(({ data }) => data)).toEqual([{ receiptKey: failed.receiptKey }]);
    const [row] = await db.select().from(rfqImportLedger).where(inArray(rfqImportLedger.receiptKey, [failed.receiptKey]));
    expect(row).toMatchObject({ status: "pending", attemptCount: 0, errorDetail: null });

    expect((await retry(failed.receiptKey)).status).toBe(409);
    expect((await retry(done.receiptKey)).status).toBe(409);
    expect((await retry(`intake/${randomUUID()}/meta/receipt.json`)).status).toBe(404);
    expect((await retry("")).status).toBe(400);
    expect(await queue.jobs(QUEUES.RFQ_IMPORT)).toHaveLength(1);
  });
});

describe("data retention", () => {
  const set = (as: TestUser, days: string) =>
    save(retention.action, as, { intent: "saveDataRetention", lineItemArchiveRetentionDays: days });
  const days = async () => (await (await open(retention.loader, admin)).json()).retentionDays;

  it("saves days between 1 and 90 and keeps the old value otherwise", async () => {
    for (const valid of ["1", "90", "30"]) {
      expect((await set(admin, valid)).status).toBe(200);
      expect(await days()).toBe(Number(valid));
    }
    for (const invalid of ["0", "91", "-5", "7.5", "", "abc"]) {
      expect((await set(admin, invalid)).status, invalid).toBe(400);
    }
    expect(await days()).toBe(30);
    expect((await save(retention.action, admin, { intent: "other" })).status).toBe(400);
  });

  it("is closed, for reading and saving, while the admin console is switched off", async () => {
    await set(admin, "30");
    await flags.set(FEATURE_FLAGS.ADMIN_CONSOLE_ACCESS, false);
    expect((await open(retention.loader, dev)).headers.get("Location")).toBe("/");
    expect((await set(dev, "1")).headers.get("Location")).toBe("/");
    expect((await open(consoleLayout.loader, dev)).headers.get("Location")).toBe("/");
    expect(await (await open(shell.loader, dev)).json()).toMatchObject({ showAdminConsole: false });
    await flags.set(FEATURE_FLAGS.ADMIN_CONSOLE_ACCESS, true);
    expect(await days()).toBe(30);
    expect(await (await open(shell.loader, dev)).json()).toMatchObject({ showAdminConsole: true });
  });
});

describe("payment link defaults", () => {
  const form = { intent: "saveStripeDefaults", limitPaymentsCount: "3" };

  it("save every checkbox, checked or not", async () => {
    await save(stripe.action, admin, { ...form, collectBillingAddress: "on", limitPayments: "on" });
    expect(await (await open(stripe.loader, admin)).json()).toEqual({
      stripeConfigured: true,
      stripeDefaults: {
        collectBillingAddress: true, collectShippingAddress: false, requirePhone: false, limitPayments: true, limitPaymentsCount: 3,
      },
    });
    expect((await save(stripe.action, admin, { intent: "other" })).status).toBe(400);
  });

  it("cannot be seen or changed while payment links are switched off", async () => {
    await save(stripe.action, admin, form);
    await flags.set(FEATURE_FLAGS.STRIPE_PAYMENT_LINKS, false);
    expect((await open(stripe.loader, admin)).headers.get("Location")).toBe("/admin");
    expect((await save(stripe.action, admin, { ...form, limitPaymentsCount: "9" })).headers.get("Location")).toBe("/admin");
    expect(await getDeveloperSetting(STRIPE_SETTINGS.LIMIT_PAYMENTS_COUNT)).toBe("3");
  });
});

describe("the console home", () => {
  it("counts people by status, without deleted ones", async () => {
    const counts = async () => (await (await open(consoleHome.loader, admin)).json()) as Record<string, number>;
    const before = await counts();
    await staff.add({ status: "pending" });
    await staff.add({ status: "disabled" });
    await staff.add({ status: "disabled", isArchived: true });
    const after = await counts();
    expect(after.totalUserCount - before.totalUserCount).toBe(2);
    expect(after.pendingUserCount - before.pendingUserCount).toBe(1);
    expect(after.activeUserCount).toBe(before.activeUserCount);
  });
});

describe("feature flags in Settings", () => {
  const key = FEATURE_FLAGS.HIDE_THUMBNAILS;
  const change = (as: TestUser, value: string) => save(settings.action, as, { intent: "saveFeatureFlags", flags: value });

  it("are changed by Admin, under their name", async () => {
    await flags.set(key, false);
    expect((await change(admin, JSON.stringify([{ key, enabled: true }]))).status).toBe(200);
    expect(await flagRow(key)).toMatchObject({ enabled: true, updatedBy: admin.id });
  });

  it("are neither shown to nor changed by role User", async () => {
    await flags.set(key, false);
    expect((await change(user, JSON.stringify([{ key, enabled: true }]))).status).toBe(400);
    expect((await flagRow(key)).enabled).toBe(false);
    const page = await (await open(settings.loader, user)).json();
    expect(page).toMatchObject({ featureFlags: [], bulkCustomers: [], bulkVendors: [], placeholderPartStatus: null });
  });

  it("shows Admin every flag, and the developer models to Dev only", async () => {
    await flags.set(FEATURE_FLAGS.BANANA_FOR_SCALE, true);
    const forAdmin = await (await open(settings.loader, admin)).json();
    expect(forAdmin.featureFlags.map((flag: { key: string }) => flag.key).sort()).toEqual(Object.values(FEATURE_FLAGS).sort());
    expect(forAdmin).toMatchObject({ bananaModelStatus: null, placeholderPartStatus: null });
    const forDev = await (await open(settings.loader, dev)).json();
    expect(forDev).toMatchObject({ bananaForScaleEnabled: true, bananaModelStatus: {}, placeholderPartStatus: {} });
  });

  it("answers 400 to a broken list", async () => {
    expect((await change(admin, "{")).status).toBe(400);
  });

  it("are pruned by Dev only, and only when the app no longer knows them", async () => {
    const stale = `retired_${randomUUID()}`;
    await db.insert(featureFlags).values({ key: stale, name: "Retired" });
    await flags.set(key, true);
    expect((await save(settings.action, admin, { intent: "pruneStaleData" })).status).toBe(400);
    expect(await flagRow(stale)).toBeDefined();
    const response = await save(settings.action, dev, { intent: "pruneStaleData" });
    expect((await response.json()).pruneResult.flags).toContain(stale);
    expect(await flagRow(stale)).toBeUndefined();
    expect((await flagRow(key)).enabled).toBe(true);
  });
});

describe("developer models in Settings", () => {
  const upload = (as: TestUser, intent: string, name = "Shop Banana.step") =>
    save(settings.action, as, { intent, file: new File(["ISO-10303-21;"], name) });

  it.each([
    ["uploadBananaModel", DEV_SETTINGS.BANANA_CAD_URL, DEV_SETTINGS.BANANA_MESH_URL, DEV_SETTINGS.BANANA_CONVERSION_STATUS],
    ["uploadPlaceholderPartModel", DEV_SETTINGS.PLACEHOLDER_PART_CAD_URL, DEV_SETTINGS.PLACEHOLDER_PART_MESH_URL, DEV_SETTINGS.PLACEHOLDER_PART_CONVERSION_STATUS],
  ])("%s stores the CAD file and its converted mesh", async (intent, cadKey, meshKey, statusKey) => {
    expect((await upload(admin, intent)).status).toBe(400);
    expect((await upload(dev, intent, "drawing.pdf")).status).toBe(400);
    expect(await getDeveloperSetting(statusKey)).toBeNull();

    expect(await (await upload(dev, intent)).json()).toMatchObject({ success: true });
    expect(await storedText(await getDeveloperSetting(cadKey))).toBe("ISO-10303-21;");
    expect(await storedText(await getDeveloperSetting(meshKey))).toBe("glTF-test-mesh");
    expect(await getDeveloperSetting(statusKey)).toBe("completed");
  });

  it("does not leave a failed conversion looking finished", async () => {
    services.use(
      http.get("http://conversion.test/status/:id", () => HttpResponse.json({ job_id: "1", status: "failed", error: "bad solid" })),
    );
    const response = await upload(dev, "uploadPlaceholderPartModel");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ success: false, error: "Conversion failed: bad solid" });
    expect(await getDeveloperSetting(DEV_SETTINGS.PLACEHOLDER_PART_CONVERSION_STATUS)).toBe("conversion_failed");
  });
});

describe("secrets", () => {
  it.each<[string, Loader]>([
    ["console layout", consoleLayout.loader],
    ["console home", consoleHome.loader],
    ["users", usersIndex.loader],
    ["job board", jobBoard.loader],
    ["RFQ intake", rfqIntake.loader],
    ["Stripe", stripe.loader],
    ["data retention", retention.loader],
    ["email", adminEmail.loader],
    ["Settings", settings.loader],
    ["app shell", shell.loader],
  ])("never reach the browser with the %s data, even for Dev", async (_name, loader) => {
    await save(jobBoard.action, admin, { intent: "updateWebhook", webhookUrl: DISCORD_URL });
    await save(rfqIntake.action, admin, { intent: "saveWebhook", webhookUrl: RECEIVER_URL });
    const response = await open(loader, dev);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toMatch(/never.in.a.browser|test-service-role-key/);
  });
});
