// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderInApp, type Submission } from "~/test/components-harness";
import JobBoardSettingsPanel from "./JobBoardSettingsPanel";

function setup(saved: { webhookConfigured: boolean; notifyRoleId: string | null }, respond?: (s: Submission) => unknown) {
  const app = renderInApp(<JobBoardSettingsPanel />, { pageData: saved, respond: respond ?? (() => ({ ok: true, message: "Saved" })) });
  const button = (name: string) => screen.getByRole("button", { name });
  return { ...app, button, click: (name: string) => app.user.click(button(name)) };
}
const configured = { webhookConfigured: true, notifyRoleId: "123456789012345678" };

afterEach(() => vi.unstubAllGlobals());

describe("JobBoardSettingsPanel", () => {
  it("never shows the stored webhook, only that there is one", async () => {
    const page = setup(configured);
    expect(screen.getByLabelText("Discord webhook")).toHaveValue("Webhook configured");
    expect(screen.getByLabelText("Notification role ID")).toHaveValue("123456789012345678");
    await page.click("Replace webhook");
    expect(screen.getByLabelText("Discord webhook")).toHaveValue("");
  });

  it("has nothing to remove when nothing is set", () => {
    const page = setup({ webhookConfigured: false, notifyRoleId: null });
    expect(page.button("Remove webhook")).toBeDisabled();
    expect(page.button("Remove notification role")).toBeDisabled();
    expect(page.button("Add webhook")).toBeEnabled();
  });

  it.each([
    ["Replace webhook", "Discord webhook", "Save webhook", " https://discord.com/api/webhooks/1/x ", { intent: "updateWebhook", webhookUrl: "https://discord.com/api/webhooks/1/x" }],
    ["Replace notification role", "Notification role ID", "Save notification role", " 999 ", { intent: "updateNotifyRole", notifyRoleId: "999" }],
  ])("%s saves the trimmed value and leaves editing", async (edit, field, save, typed, fields) => {
    const page = setup(configured);
    await page.click(edit);
    expect(page.button(save)).toBeDisabled();
    await page.user.type(screen.getByLabelText(field), typed);
    await page.click(save);
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(page.submissions.map((s) => s.fields)).toEqual([fields]);
    expect(await screen.findByRole("button", { name: edit })).toBeEnabled();
  });

  it("keeps a refused value for correction, and drops it on cancel", async () => {
    const page = setup(configured, () => ({ ok: false, message: "Not a Discord webhook URL" }));
    await page.click("Replace webhook");
    await page.user.type(screen.getByLabelText("Discord webhook"), "https://example.test");
    await page.click("Save webhook");
    expect(await screen.findByText("Not a Discord webhook URL")).toBeVisible();
    expect(screen.getByLabelText("Discord webhook")).toHaveValue("https://example.test");
    await waitFor(() => expect(page.button("Cancel editing webhook")).toBeEnabled());
    await page.click("Cancel editing webhook");
    await page.click("Replace webhook");
    expect(screen.getByLabelText("Discord webhook")).toHaveValue("");
  });

  it.each([
    ["Remove webhook", "clearWebhook"],
    ["Remove notification role", "clearNotifyRole"],
  ])("%s clears that setting only", async (name, intent) => {
    vi.stubGlobal("confirm", () => true);
    const page = setup(configured);
    await page.click(name);
    await waitFor(() => expect(page.submissions.map((s) => s.fields)).toEqual([{ intent }]));
  });

  it.fails("BUG: the webhook, which nobody can read back, is removed with one click and no question", async () => {
    vi.stubGlobal("confirm", () => false);
    const page = setup(configured);
    await page.click("Remove webhook");
    expect(page.submissions).toHaveLength(0);
  });
});
