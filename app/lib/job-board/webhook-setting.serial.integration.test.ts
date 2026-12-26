/** Owns the job board settings. */
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { ownDeveloperSettings } from "~/test/services-settings";

import { db } from "../db";
import { developerSettings } from "../db/schema";
import { JOB_BOARD_SETTINGS, setDeveloperSetting } from "../developerSettings";
import {
  getJobBoardSettings,
  getJobBoardWebhookSetting,
  saveJobBoardNotifyRoleIdSetting,
  saveJobBoardSettings,
  saveJobBoardWebhookSetting,
} from "./webhook-setting.server";

const URL_A = "https://discord.com/api/webhooks/123/secret-a";
const URL_B = "https://discord.com/api/webhooks/456/secret-b";
const ROLE = "987654321098765432";
ownDeveloperSettings(Object.values(JOB_BOARD_SETTINGS));

beforeEach(async () => {
  await setDeveloperSetting(JOB_BOARD_SETTINGS.WEBHOOK_URL, URL_A);
  await setDeveloperSetting(JOB_BOARD_SETTINGS.NOTIFY_ROLE_ID, ROLE);
});

const nothingChanged = async () =>
  expect(await getJobBoardSettings()).toEqual({
    webhook: { configured: true, maskedUrl: "https://discord.com", url: URL_A },
    notifyRoleId: ROLE,
  });

describe("job board settings", () => {
  it("saves both values, hides the token from the answer, and records who did it", async () => {
    const answer = await saveJobBoardSettings({ webhookUrl: ` ${URL_B} `, notifyRoleId: "" }, "admin@staff.example");
    expect(answer).toEqual({ ok: true, maskedUrl: "https://discord.com", notifyRoleId: null });
    expect(await getJobBoardSettings()).toMatchObject({ webhook: { url: URL_B }, notifyRoleId: null });
    const [row] = await db.select().from(developerSettings).where(eq(developerSettings.key, JOB_BOARD_SETTINGS.WEBHOOK_URL));
    expect(row.updatedBy).toBe("admin@staff.example");
  });

  it.each([
    [{ webhookUrl: "https://evil.example/api/webhooks/1/x", notifyRoleId: ROLE }],
    [{ webhookUrl: URL_B, notifyRoleId: "@everyone" }],
  ])("saves neither value when one is wrong: %j", async (input) => {
    expect(await saveJobBoardSettings(input, "admin")).toMatchObject({ ok: false });
    await nothingChanged();
  });

  it("refuses a bad value on the single-field forms too", async () => {
    expect(await saveJobBoardWebhookSetting("http://discord.com/api/webhooks/1/x", "admin")).toMatchObject({ ok: false });
    expect(await saveJobBoardNotifyRoleIdSetting("12", "admin")).toMatchObject({ ok: false });
    await nothingChanged();
  });

  it("an empty webhook turns the job board off", async () => {
    expect(await saveJobBoardWebhookSetting("  ", "admin")).toEqual({ ok: true, maskedUrl: "" });
    expect(await getJobBoardWebhookSetting()).toEqual({ configured: false, maskedUrl: "", url: "" });
    expect(await saveJobBoardNotifyRoleIdSetting(ROLE, "admin")).toEqual({ ok: true, roleId: ROLE });
  });
});
