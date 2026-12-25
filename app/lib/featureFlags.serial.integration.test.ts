import "~/test/route-stage";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "./db";
import { developerSettings, featureFlags, orderAttachments } from "./db/schema";
import {
  DEV_SETTINGS,
  getBananaModelUrls,
  getDeveloperSetting,
  getLineItemArchiveRetentionDays,
  getPlaceholderPartUrls,
  getStripeDefaults,
  parseLineItemRetentionDaysInput,
  pruneStaleDeveloperSettings,
  setBananaModelUrls,
  setDeveloperSetting,
  setLineItemArchiveRetentionDays,
  setPlaceholderPartUrls,
  STRIPE_SETTINGS,
} from "./developerSettings";
import {
  canUserAccessAdminConsole,
  canUserAccessEvents,
  canUserAccessPriceCalculator,
  canUserUploadCadRevision,
  canUserUploadMesh,
  FEATURE_FLAGS,
  getAllFeatureFlags,
  getFeatureFlag,
  initializeFeatureFlags,
  isExampleEmailLayoutsEnabled,
  isFeatureEnabled,
  isOutboundEmailEnabled,
  isStripePaymentLinksEnabled,
  pruneStaleFeatureFlags,
  shouldHideLineItemThumbnails,
  shouldShowEventsInNav,
  shouldShowVersionInHeader,
  updateFeatureFlag,
} from "./featureFlags";
import { getLineItemsByOrderId } from "./lineItems";
import { getOrderAttachments } from "./attachments";
import { archiveOrderLineItem } from "./line-item-archive.server";
import { duplicateOrder } from "./orders";
import { downloadFile, uploadFile } from "./s3.server";
import { createOrdersFixture } from "~/test/orders-fixture";

const fixture = createOrdersFixture("flag");
let savedFlags: Array<typeof featureFlags.$inferSelect>;
let savedSettings: Array<typeof developerSettings.$inferSelect>;

beforeEach(async () => {
  savedFlags = await db.select().from(featureFlags);
  savedSettings = await db.select().from(developerSettings);
  await db.delete(featureFlags);
  await db.delete(developerSettings);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete(featureFlags);
  await db.delete(developerSettings);
  if (savedFlags.length) await db.insert(featureFlags).values(savedFlags);
  if (savedSettings.length) await db.insert(developerSettings).values(savedSettings);
});
afterAll(() => fixture.cleanup());

const F = FEATURE_FLAGS;
const roles = ["User", "Admin", "Dev", null] as const;
const allowed = async (check: (role?: string | null) => Promise<boolean>) => {
  const result: string[] = [];
  for (const role of roles) if (await check(role)) result.push(String(role));
  return result.join();
};
const turn = async (key: string, enabled: boolean) => {
  await isFeatureEnabled(key);
  await updateFeatureFlag(key, enabled, "test");
};

describe("a fresh install", () => {
  it("sends no email, takes no payments and opens no privileged feature", async () => {
    expect(await isOutboundEmailEnabled()).toBe(false);
    expect(await isStripePaymentLinksEnabled()).toBe(false);
    expect(await isExampleEmailLayoutsEnabled()).toBe(false);
    expect(await shouldShowVersionInHeader()).toBe(false);
    expect(await shouldHideLineItemThumbnails()).toBe(false);
    expect(await shouldShowEventsInNav()).toBe(true);
    expect(await allowed(canUserAccessAdminConsole)).toBe("");
    expect(await allowed(canUserUploadMesh)).toBe("");
    expect(await allowed(canUserUploadCadRevision)).toBe("");
    expect(await allowed(canUserAccessPriceCalculator)).toBe("Admin,Dev");
    expect(await allowed(canUserAccessEvents)).toBe("User,Admin,Dev,null");
  });

  it("enables exactly these features", async () => {
    await initializeFeatureFlags();
    const flags = await getAllFeatureFlags();
    expect(flags.filter((f) => f.enabled).map((f) => f.key).sort()).toEqual([
      "events_access_all",
      "events_nav_visible",
      "pdf_auto_download",
      "price_calculator_dev",
    ]);
    expect(flags.map((f) => f.key).sort()).toEqual(Object.values(F).sort());
  });

  it("treats an unknown flag as off and does not create it", async () => {
    expect(await isFeatureEnabled("no_such_flag")).toBe(false);
    expect(await getFeatureFlag("no_such_flag")).toBeUndefined();
    expect(await updateFeatureFlag("no_such_flag", true, "test")).toBeUndefined();
  });

  it("survives two first requests racing to create the same flag", async () => {
    const answers = await Promise.all(Array.from({ length: 5 }, () => isFeatureEnabled(F.PDF_AUTO_DOWNLOAD)));
    expect(answers).toEqual([true, true, true, true, true]);
    expect(await getAllFeatureFlags()).toHaveLength(1);
  });
});

describe("a deploy", () => {
  it("updates flag texts and adds missing flags without changing what staff switched", async () => {
    await turn(F.OUTBOUND_EMAIL_ENABLED, true);
    await turn(F.EVENTS_NAV_VISIBLE, false);
    await db.update(featureFlags).set({ name: "Old name" }).where(eq(featureFlags.key, F.OUTBOUND_EMAIL_ENABLED));
    await initializeFeatureFlags();
    await initializeFeatureFlags();
    expect(await getFeatureFlag(F.OUTBOUND_EMAIL_ENABLED)).toMatchObject({
      name: "Enable Email Sending",
      enabled: true,
      updatedBy: "test",
    });
    expect(await isFeatureEnabled(F.EVENTS_NAV_VISIBLE)).toBe(false);
  });

  it("prunes flags and settings the app no longer knows, and only those", async () => {
    await initializeFeatureFlags();
    await db.insert(featureFlags).values({ key: "retired", name: "Retired", enabled: true });
    expect(await pruneStaleFeatureFlags()).toEqual(["retired"]);
    expect(await pruneStaleFeatureFlags()).toEqual([]);
    expect(await getAllFeatureFlags()).toHaveLength(Object.values(F).length);

    const known = [DEV_SETTINGS.BANANA_CAD_URL, STRIPE_SETTINGS.REQUIRE_PHONE, "line_item_archive_retention_days",
      "rfq_intake_sync_state", "rfq_intake_outbound_webhook_url", "job_board_webhook_url", "job_board_notify_role_id"];
    for (const key of [...known, "retired_setting"]) await setDeveloperSetting(key, "x");
    expect(await pruneStaleDeveloperSettings()).toEqual(["retired_setting"]);
    expect(await pruneStaleDeveloperSettings()).toEqual([]);
    expect((await db.select().from(developerSettings)).map((s) => s.key).sort()).toEqual([...known].sort());
  });
});

describe("who gets a feature", () => {
  it.each([
    ["mesh upload", canUserUploadMesh, [F.MESH_UPLOADS_DEV], "Dev"],
    ["mesh upload", canUserUploadMesh, [F.MESH_UPLOADS_ALL], "User,Admin,Dev,null"],
    ["CAD revisions", canUserUploadCadRevision, [F.CAD_REVISIONS_DEV], "Dev"],
    ["CAD revisions", canUserUploadCadRevision, [F.CAD_REVISIONS_ADMIN], "Admin,Dev"],
    ["CAD revisions", canUserUploadCadRevision, [F.CAD_REVISIONS_ALL], "User,Admin,Dev,null"],
    ["price calculator", canUserAccessPriceCalculator, [F.PRICE_CALCULATOR_ALL], "User,Admin,Dev,null"],
    ["admin console", canUserAccessAdminConsole, [F.ADMIN_CONSOLE_ACCESS], "Admin,Dev"],
  ])("%s with only %s on", async (_name, check, on, expected) => {
    await turn(F.PRICE_CALCULATOR_DEV, false);
    for (const key of on) await turn(key, true);
    expect(await allowed(check)).toBe(expected);
  });

  it("keeps the event log open to Admin and Dev when it is closed for everyone else", async () => {
    await turn(F.EVENTS_ACCESS_ALL, false);
    expect(await allowed(canUserAccessEvents)).toBe("Admin,Dev");
  });
});

describe("Stripe checkout defaults", () => {
  it("collect everything and limit to one payment until told otherwise", async () => {
    const defaults = {
      collectBillingAddress: true,
      collectShippingAddress: true,
      requirePhone: true,
      limitPayments: true,
      limitPaymentsCount: 1,
    };
    expect(await getStripeDefaults()).toEqual(defaults);
    await setDeveloperSetting(STRIPE_SETTINGS.LIMIT_PAYMENTS_COUNT, "junk");
    expect(await getStripeDefaults()).toEqual(defaults);
  });

  it("follow each saved setting on its own", async () => {
    await setDeveloperSetting(STRIPE_SETTINGS.COLLECT_SHIPPING_ADDRESS, "false");
    await setDeveloperSetting(STRIPE_SETTINGS.LIMIT_PAYMENTS_COUNT, "3");
    expect(await getStripeDefaults()).toMatchObject({
      collectBillingAddress: true,
      collectShippingAddress: false,
      limitPaymentsCount: 3,
    });
  });
});

describe("how long archived line items are kept", () => {
  it.each([
    [null, 7], ["", 7], ["  ", 7], ["1", 1], ["90", 90], ["0", 7], ["91", 7], ["-5", 7], ["abc", 7],
  ])("stored value %j means %i days", async (stored, days) => {
    await setDeveloperSetting("line_item_archive_retention_days", stored);
    expect(await getLineItemArchiveRetentionDays()).toBe(days);
  });

  it.each([
    [null, "Retention days is required"],
    [" ", "Retention days is required"],
    ["1.5", "Retention days must be a whole number"],
    ["-1", "Retention days must be a whole number"],
    ["1e1", "Retention days must be a whole number"],
    ["0", "Retention days must be at least 1"],
    ["91", "Retention days must be at most 90"],
  ])("refuses the form value %j", (value, error) => {
    expect(parseLineItemRetentionDaysInput(value)).toEqual({ ok: false, error });
  });

  it("sets the delete date of the next archived line", async () => {
    expect(parseLineItemRetentionDaysInput(" 30 ")).toEqual({ ok: true, days: 30 });
    await setLineItemArchiveRetentionDays(30, "test");
    const order = await fixture.order();
    const line = await fixture.line(order.id);
    await archiveOrderLineItem(line.id, order.id);
    expect(await getLineItemsByOrderId(order.id)).toEqual([]);
    const event = (await fixture.events("order", order.id)).at(-1)!;
    const due = new Date((event.metadata as { hardDeleteAt: string }).hardDeleteAt).getTime();
    expect(Math.round((due - Date.now()) / 86_400_000)).toBe(30);
  });
});

describe("saving settings", () => {
  it("overwrites in place, clears with null and remembers who", async () => {
    await setDeveloperSetting("job_board_notify_role_id", "1", "a@x");
    await setDeveloperSetting("job_board_notify_role_id", "2", "b@x");
    const rows = await db.select().from(developerSettings);
    expect(rows).toEqual([expect.objectContaining({ value: "2", updatedBy: "b@x" })]);
    await setDeveloperSetting("job_board_notify_role_id", null);
    expect(await getDeveloperSetting("job_board_notify_role_id")).toBeNull();
  });

  it.each([
    ["banana", setBananaModelUrls, getBananaModelUrls],
    ["placeholder part", setPlaceholderPartUrls, getPlaceholderPartUrls],
  ])("%s model: a finished conversion does not lose the CAD file", async (_name, save, load) => {
    expect(await load()).toEqual({ cadUrl: null, meshUrl: null, conversionStatus: null });
    expect(await save({ cadUrl: "cad.step", conversionStatus: "in_progress" })).toBe(true);
    expect(await save({ meshUrl: "mesh.glb", conversionStatus: "completed" })).toBe(true);
    expect(await load()).toEqual({ cadUrl: "cad.step", meshUrl: "mesh.glb", conversionStatus: "completed" });
    expect(await save({ cadUrl: null })).toBe(true);
    expect((await load()).cadUrl).toBeNull();
  });

  it("reports a failed save and reads as unset when the table is unreachable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const down = () => {
      throw new Error("connection lost");
    };
    vi.spyOn(db, "insert").mockImplementation(down);
    vi.spyOn(db, "select").mockImplementation(down);
    expect(await setDeveloperSetting("x", "1")).toBe(false);
    expect(await setBananaModelUrls({ cadUrl: "a" })).toBe(false);
    expect(await setPlaceholderPartUrls({ meshUrl: "a" })).toBe(false);
    expect(await getDeveloperSetting("x")).toBeNull();
  });
});

describe("duplicating an order's files", () => {
  async function sourceWithFiles(thumbnails = true) {
    const order = await fixture.order();
    const key = `orders/${order.id}/source.pdf`;
    const thumbnailS3Key = thumbnails ? `orders/${order.id}/source-thumb.png` : null;
    for (const name of [key, thumbnailS3Key]) {
      if (name) await uploadFile({ key: name, buffer: Buffer.from(name), contentType: "application/pdf", fileName: "a" });
    }
    const file = await fixture.attachment({ s3Key: key, thumbnailS3Key, fileName: "PO.pdf" });
    await db.insert(orderAttachments).values({ orderId: order.id, attachmentId: file.id });
    return { order, key, file };
  }
  async function duplicate(id: number) {
    const result = await duplicateOrder(id);
    if (result.orderId) fixture.track.orderIds.push(result.orderId);
    expect(result.success).toBe(true);
    return getOrderAttachments(result.orderId!);
  }

  it("copies nothing by default", async () => {
    const { order } = await sourceWithFiles();
    expect(await duplicate(order.id)).toEqual([]);
  });

  it("makes independent copies in storage when switched on", async () => {
    await turn(F.DUPLICATE_INCLUDE_ATTACHMENTS, true);
    const { order, key, file } = await sourceWithFiles();
    const [copy, ...rest] = await duplicate(order.id);
    expect(rest).toEqual([]);
    expect(copy).toMatchObject({ fileName: "PO.pdf", contentType: "application/pdf" });
    expect(copy.id).not.toBe(file.id);
    expect(copy.s3Key).not.toBe(key);
    expect((await downloadFile(copy.s3Key)).toString()).toBe(key);
    expect((await downloadFile(copy.thumbnailS3Key!)).toString()).toBe(file.thumbnailS3Key);
    expect(await getOrderAttachments(order.id)).toHaveLength(1);
  });

  it("still duplicates the order when one file is missing from storage", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await turn(F.DUPLICATE_INCLUDE_ATTACHMENTS, true);
    const { order } = await sourceWithFiles(false);
    const lost = await fixture.attachment({ s3Key: `orders/${order.id}/lost.pdf`, fileName: "lost.pdf" });
    await db.insert(orderAttachments).values({ orderId: order.id, attachmentId: lost.id });
    expect((await duplicate(order.id)).map((a) => a.fileName)).toEqual(["PO.pdf"]);
  });
});
