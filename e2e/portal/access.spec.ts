/** Who may see what: signing in and out, other shops' records and revoked access. */
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, open, test } from "./fixtures";

/**
 * Requests a URL as the signed-in browser, without following redirects. A
 * refusal here is not logged as a browser error. Node may not resolve
 * *.localhost as browsers do, so this connects to localhost and names the host.
 */
async function get(page: Page, path: string) {
  const url = new URL(path, page.url());
  const headers = {
    Host: url.host,
    Cookie: (await page.context().cookies(url.href))
      .map(({ name, value }) => `${name}=${value}`)
      .join("; "),
  };
  if (url.hostname.endsWith(".localhost")) url.hostname = "localhost";
  return page.request.get(url.href, { headers, maxRedirects: 0 });
}

const account = (page: Page) => page.getByRole("button", { name: /^Account for / });
const loginFor = (path: string) => `/portal/login?next=${encodeURIComponent(path)}`;

test("a signed-out job link returns to the job after signing in @mobile", async ({ page, shop }) => {
  const path = `/v/${shop.accountId}/jobs/${shop.orderNumber}`;
  await open(page, path);
  await expect(page).toHaveURL(loginFor(path));

  await page.getByLabel("Email", { exact: true }).fill(shop.email);
  await page.getByLabel("Password", { exact: true }).fill(shop.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await expect(page).toHaveURL(path);
  await expect(page.getByRole("heading", { level: 1, name: shop.orderNumber, exact: true })).toBeVisible();
});

test("someone with one account is not offered another @mobile", async ({ page, shop }) => {
  await shop.login(page);
  // The account chooser goes straight to the only account.
  await open(page, "/portal/accounts");
  await expect(page).toHaveURL(`/v/${shop.accountId}/board`);

  await expect(account(page)).toContainText(shop.name);
  await account(page).click();
  await expect(page.getByRole("link", { name: "My profile" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Switch account" })).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(page.getByRole("link", { name: "My profile" })).toBeHidden();
  await expect(account(page)).toBeFocused();

  await account(page).click();
  await page.getByRole("link", { name: "My profile" }).click();
  await expect(page).toHaveURL("/portal/profile");
  await expect(page.getByLabel("Email", { exact: true })).toHaveValue(shop.email);
});

test("logging out closes the shop's pages, also with Back @mobile", async ({ page, shop }) => {
  await shop.login(page);
  const current = `/v/${shop.accountId}/current`;
  await open(page, current);
  await account(page).click();
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL("/portal/login");

  await page.goBack();
  await expect(page).toHaveURL(loginFor(current));
  await expect(page.getByText(shop.orderNumber)).toHaveCount(0);

  const packet = `/v/${shop.accountId}/jobs/${shop.orderNumber}/packet`;
  const refused = await get(page, packet);
  expect(refused.status()).toBe(302);
  expect(refused.headers().location).toBe(loginFor(packet));
});

test("another shop's pages and downloads are refused", async ({ page, shop }) => {
  await shop.login(page);
  // The same kind of request works for the shop's own job.
  const own = await get(page, `/v/${shop.accountId}/jobs/${shop.orderNumber}/packet`);
  expect(own.status()).toBe(200);
  expect(own.headers()["content-type"]).toBe("application/zip");
  expect((await own.body()).subarray(0, 2).toString()).toBe("PK");

  const other = `/v/${shop.otherAccountId}`;
  for (const path of ["/board", "/current", "/past", "/notifications", `/jobs/${shop.otherOrderNumber}`]) {
    const response = await get(page, other + path);
    expect(response.status(), path).toBe(403);
    expect(await response.text(), path).toContain("You don’t have access to this account");
  }

  // A real shop must look the same as one that does not exist.
  const file = `files/document-${randomUUID()}`;
  for (const accountId of [shop.otherAccountId, randomUUID()]) {
    for (const download of ["packet", file]) {
      const response = await get(page, `/v/${accountId}/jobs/${shop.otherOrderNumber}/${download}`);
      expect(response.status(), download).toBe(403);
      expect(await response.text(), download).toBe("Access unavailable");
      expect(response.headers()["content-disposition"]).toBeUndefined();
    }
  }
});

test("another shop's job cannot be reached through your own account", async ({ page, shop }) => {
  await shop.login(page);
  for (const view of ["board", "current", "past"]) {
    await open(page, `/v/${shop.accountId}/${view}`);
    await expect(page.getByRole("searchbox", { name: "Search jobs" })).toBeVisible();
    await expect(page.getByText(shop.otherOrderNumber)).toHaveCount(0);
  }

  // A real order must look the same as one that does not exist.
  for (const orderNumber of [shop.otherOrderNumber, randomUUID()]) {
    const jobPath = `/v/${shop.accountId}/jobs/${orderNumber}`;
    const document = await get(page, jobPath);
    expect(document.status()).toBe(404);
    expect(await document.text()).toContain("Page unavailable");

    const packet = await get(page, `${jobPath}/packet`);
    expect(packet.status()).toBe(404);
    expect(await packet.text()).toBe("Not found");
    expect(packet.headers()["content-disposition"]).toBeUndefined();
  }
});

test("revoking access ends an open session on its next click @mobile", async ({ page, shop }) => {
  await shop.login(page);
  const path = `/v/${shop.accountId}/jobs/${shop.orderNumber}`;
  await open(page, path);
  await expect(page.getByRole("heading", { level: 1, name: shop.orderNumber, exact: true })).toBeVisible();

  await shop.revoke();
  await page.getByRole("navigation", { name: "Jobs" }).getByRole("link", { name: "Past jobs" }).click();
  await expect(page).toHaveURL("/portal/login?ended=1");
  await expect(page.getByRole("status")).toContainText("Your portal access has changed");
  await expect(page.getByText(shop.orderNumber)).toHaveCount(0);

  // The session is over too, not just that page.
  await open(page, path);
  await expect(page).toHaveURL(loginFor(path));
});

test("revoking access stops the next direct download", async ({ page, shop }) => {
  await shop.login(page);
  const packet = `/v/${shop.accountId}/jobs/${shop.orderNumber}/packet`;
  expect((await get(page, packet)).status()).toBe(200);

  await shop.revoke();
  const refused = await get(page, packet);
  expect(refused.status()).toBe(302);
  expect(refused.headers().location).toBe("/portal/login?ended=1");
  expect(refused.headers()["content-disposition"]).toBeUndefined();
});
