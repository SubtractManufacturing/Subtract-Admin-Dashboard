/** Forgotten password, from the sign-in page to the reset email and back in. */
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";

import { localUrl } from "./env";
import { expect, open, test } from "./fixtures";

// These would keep a copy of the reset link.
test.use({ trace: "off", screenshot: "off", video: "off" });

type Message = { ID: string; To: { Address: string }[] };

async function mailpit(path: string, init?: RequestInit) {
  const response = await fetch(new URL(path, localUrl("PORTAL_DEV_MAILBOX_URL")), {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`The local inbox returned ${response.status}.`);
  return response;
}

/** Mailpit matches part of an address, so keep only mail to exactly this one. */
async function messagesTo(email: string) {
  const query = new URLSearchParams({ query: `to:"${email}"` });
  const { messages } = (await (await mailpit(`/api/v1/search?${query}`)).json()) as { messages: Message[] };
  return messages.filter(({ To }) => To.length === 1 && To[0].Address.toLowerCase() === email.toLowerCase());
}

async function deleteMessagesTo(email: string) {
  const IDs = (await messagesTo(email)).map(({ ID }) => ID);
  if (IDs.length === 0) return; // Mailpit reads an empty list as "delete everything".
  await mailpit("/api/v1/messages", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ IDs }),
  });
}

/** Not `page.goto`: its step title and errors would put the link in the report. */
async function follow(page: Page, link: string) {
  const arrived = page.waitForEvent("framenavigated");
  await page.evaluate((url) => location.assign(url), link);
  await arrived;
}

async function choosePassword(page: Page, password: string) {
  await page.getByLabel("New password", { exact: true }).fill(password);
  await page.getByLabel("Confirm new password").fill(password);
  await page.getByRole("button", { name: "Change password" }).click();
}

test("a vendor resets a forgotten password from the emailed link", async ({ page, context, shop, baseURL }) => {
  expect(shop.email).toMatch(/@example\.test$/);
  try {
    await open(page, "/portal/login");
    await page.getByRole("link", { name: "Forgot your password?" }).click();
    // The sign-in page has an Email field too.
    await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
    await page.getByLabel("Email").fill(shop.email);
    await page.getByRole("button", { name: "Email me a reset link" }).click();
    await expect(page.getByRole("status")).toContainText("a reset link is on its way");

    await expect
      .poll(async () => (await messagesTo(shop.email)).length, {
        message: "one reset email (the server sends at most 5 in 15 minutes)",
        timeout: 20_000,
      })
      .toBe(1);
    const [{ ID }] = await messagesTo(shop.email);
    const { HTML } = (await (await mailpit(`/api/v1/message/${ID}`)).json()) as { HTML: string };
    const link = /href="([^"]*\/portal\/reset#token=[^"]+)"/.exec(HTML)?.[1];
    if (!link) throw new Error("The email has no reset link.");
    const { origin, hash } = new URL(link);
    expect(origin).toBe(new URL(baseURL!).origin);

    await test.step("the email fits a narrow screen and shows the logo", async () => {
      const email = await context.newPage();
      await email.setViewportSize({ width: 320, height: 800 });
      // The delivered markup, minus the token: a failure report describes the page.
      await email.setContent(HTML.replaceAll(hash, "#token=hidden"));
      const logo = email.getByRole("img", { name: "Subtract Manufacturing" });
      await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
      await expect(email.getByRole("link", { name: "Reset password" })).toBeVisible();
      const overflow = await email.evaluate(() => {
        const root = document.scrollingElement ?? document.documentElement;
        return root.scrollWidth - root.clientWidth;
      });
      expect(overflow, "horizontal overflow in pixels").toBeLessThanOrEqual(0);
      await email.close();
    });

    const password = `Reset-${randomUUID()}`;
    await follow(page, link);
    await choosePassword(page, password);
    await expect(page.getByRole("status")).toContainText("Your password was changed");

    await test.step("the link does not work twice", async () => {
      // A separate page, because the browser logs the refusal as an error.
      const again = await context.newPage();
      await follow(again, link);
      await choosePassword(again, `Reset-${randomUUID()}`);
      await expect(again.getByRole("alert")).toContainText("already used");
      await again.close();
    });

    await open(page, "/portal/login");
    await page.getByLabel("Email").fill(shop.email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(new RegExp(`/v/${shop.accountId}/board$`));
    await open(page, `/v/${shop.accountId}/jobs/${encodeURIComponent(shop.orderNumber)}`);
    await expect(page.getByRole("heading", { level: 1, name: shop.orderNumber })).toBeVisible();
  } finally {
    await deleteMessagesTo(shop.email);
  }
});
