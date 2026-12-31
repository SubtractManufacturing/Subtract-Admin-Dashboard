/**
 * One Supabase sign-in, two sites. A password proves who someone is. Each site
 * still decides for itself whether they may enter, and leaves the other alone.
 *
 * Both sites are open in one browser here, as for a real person with both.
 * Supabase ends every session without MFA when its owner passes an MFA check, so
 * signing in to the staff site ends an earlier portal session. These tests
 * therefore sign in to the staff site first.
 */
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { eq } from "drizzle-orm";

import { portalMemberships } from "../../app/lib/db/schema";
import { staffOrigin } from "./env";
import { expect, open, request, test } from "./fixtures";
import { staleTotp, totp } from "./totp";

// The enrollment page shows the authenticator secret.
test.use({ trace: "off", screenshot: "off", video: "off" });

type Person = { email: string; password: string };

const staff = staffOrigin();
const staffUrl = (pathname: string) => (url: URL) => url.origin === staff && url.pathname === pathname;
const staffAccount = (page: Page, { email }: Person) =>
  page.getByRole("button").filter({ hasText: email });

async function enterPassword(page: Page, loginUrl: string, { email, password }: Person) {
  await open(page, loginUrl);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: /^sign in$/i }).click();
}

async function enterCode(page: Page, code: string) {
  await page.getByLabel("6-digit code").fill(code);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

async function signInToStaff(page: Page, person: Person, secret: string) {
  await enterPassword(page, `${staff}/login`, person);
  await expect(page).toHaveURL(staffUrl("/mfa"));
  await enterCode(page, totp(secret));
  await expect(page).toHaveURL(staffUrl("/"));
}

/** Loads a staff page afresh, so the server decides again. */
async function expectStaffAccess(page: Page, person: Person) {
  await open(page, `${staff}/orders`);
  await expect(page).toHaveURL(staffUrl("/orders"));
  await expect(staffAccount(page, person)).toBeVisible();
}

async function expectPortalAccess(page: Page, accountId: string) {
  await open(page, `/v/${accountId}/current`);
  await expect(page).toHaveURL(`/v/${accountId}/current`);
  await expect(page.getByRole("heading", { level: 1, name: "Current jobs", exact: true })).toBeVisible();
}

test("a portal user cannot enter the staff site and stays signed in to the portal", async ({ page, context, shop }) => {
  await shop.login(page);

  const staffPage = await context.newPage();
  await enterPassword(staffPage, `${staff}/login`, shop);
  await expect(staffPage.getByText(/does not have access/i)).toBeVisible();
  await expect(staffPage).toHaveURL(staffUrl("/login"));

  for (const path of ["/", "/orders", `/download/attachment/${randomUUID()}`]) {
    const response = await request(staffPage, path);
    expect(response.status(), path).toBe(302);
    expect(response.headers().location, path).toMatch(/^\/login(\?|$)/);
  }
  // Nor can they reach the page where staff set up an authenticator.
  await open(staffPage, `${staff}/mfa`);
  await expect(staffPage).toHaveURL(staffUrl("/login"));
  expect(await shop.authenticators()).toEqual([]);

  await expectPortalAccess(page, shop.accountId);
});

test("a password alone does not open the staff site for someone with both", async ({ page, shop }) => {
  await shop.joinStaff();
  const secret = await shop.addAuthenticator();
  await enterPassword(page, `${staff}/login`, shop);
  await expect(page).toHaveURL(staffUrl("/mfa"));

  await test.step("pages, downloads and actions still ask for a code", async () => {
    const file = `/download/attachment/${randomUUID()}`;
    for (const [path, method] of [["/", "GET"], ["/orders", "GET"], [file, "GET"], ["/orders?index", "POST"]] as const) {
      const response = await request(page, path, method);
      expect(response.status(), `${method} ${path}`).toBe(302);
      expect(response.headers().location, `${method} ${path}`).toMatch(/^\/mfa(\?|$)/);
    }
  });

  await test.step("a wrong code is refused", async () => {
    await enterCode(page, staleTotp(secret));
    await expect(page.getByRole("alert")).toContainText("That code is not right");
    await open(page, `${staff}/orders`);
    await expect(page).toHaveURL(staffUrl("/mfa"));
  });

  await enterCode(page, totp(secret));
  await expect(page).toHaveURL(staffUrl("/orders"));
  await expectStaffAccess(page, shop);
});

test("signing out of one site leaves the other signed in", async ({ page, context, shop, baseURL }) => {
  await shop.joinStaff();
  const secret = await shop.addAuthenticator();
  const staffPage = await context.newPage();
  await signInToStaff(staffPage, shop, secret);
  // The portal asks for the same password and no code.
  await shop.login(page);

  await test.step("the sites share no cookies, and scripts cannot read them", async () => {
    const names = async (url: string) => (await context.cookies(url)).map(({ name }) => name);
    const [staffCookies, portalCookies] = [await names(staff), await names(baseURL!)];
    expect(staffCookies.length).toBeGreaterThan(0);
    expect(portalCookies.length).toBeGreaterThan(0);
    expect(staffCookies.filter((name) => portalCookies.includes(name))).toEqual([]);
    // Compared as booleans, so a failure does not print a session.
    for (const site of [staffPage, page])
      expect(await site.evaluate(() => document.cookie === ""), new URL(site.url()).origin).toBe(true);
  });

  await test.step("signing out of the portal", async () => {
    await page.getByRole("button", { name: /^Account for / }).click();
    await page.getByRole("button", { name: "Log out" }).click();
    await expect(page).toHaveURL("/portal/login");
    await expectStaffAccess(staffPage, shop);
  });

  await test.step("signing out of the staff site", async () => {
    await shop.login(page);
    await staffAccount(staffPage, shop).click();
    await staffPage.getByRole("button", { name: "Log out" }).click();
    await expect(staffPage).toHaveURL(staffUrl("/login"));
    await open(staffPage, `${staff}/orders`);
    await expect(staffPage).toHaveURL(staffUrl("/login"));
    await expectPortalAccess(page, shop.accountId);
  });
});

test("staff without a membership are refused by the portal and stay signed in as staff", async ({ page, context, shop, database }) => {
  await database.delete(portalMemberships).where(eq(portalMemberships.userId, shop.userId));
  await shop.joinStaff();
  const secret = await shop.addAuthenticator();
  const staffPage = await context.newPage();
  await signInToStaff(staffPage, shop, secret);

  await enterPassword(page, "/portal/login", shop);
  await expect(page.getByRole("alert")).toContainText("no active portal access");
  await open(page, `/v/${shop.accountId}/board`);
  await expect(page).toHaveURL(/\/portal\/login\?next=/);

  await expectStaffAccess(staffPage, shop);
});

test("losing portal access leaves staff access", async ({ page, context, shop }) => {
  await shop.joinStaff();
  const secret = await shop.addAuthenticator();
  const staffPage = await context.newPage();
  await signInToStaff(staffPage, shop, secret);
  await shop.login(page);

  await shop.revoke();
  await open(page, `/v/${shop.accountId}/current`);
  await expect(page).toHaveURL("/portal/login?ended=1");
  await expectStaffAccess(staffPage, shop);
});

test("losing staff access leaves portal access", async ({ page, context, shop }) => {
  await shop.joinStaff();
  const secret = await shop.addAuthenticator();
  const staffPage = await context.newPage();
  await signInToStaff(staffPage, shop, secret);
  await shop.login(page);

  await shop.disableStaff();
  await open(staffPage, `${staff}/orders`);
  await expect(staffPage).toHaveURL(staffUrl("/login"));
  await expect(staffPage.getByText(/account disabled/i)).toBeVisible();
  await expectPortalAccess(page, shop.accountId);
});

test("staff set up an authenticator at their first sign-in and need it at the next", async ({ page, shop }) => {
  await shop.joinStaff();
  await enterPassword(page, `${staff}/login`, shop);
  await expect(page).toHaveURL(staffUrl("/mfa"));
  await page.getByRole("button", { name: "Set up authenticator" }).click();
  await expect(page.getByRole("img", { name: "QR code for your authenticator app" })).toBeVisible();
  const secret = (await page.getByRole("code").innerText()).trim();

  await test.step("an unfinished setup opens nothing", async () => {
    await enterCode(page, staleTotp(secret));
    await expect(page.getByRole("alert")).toContainText("That code is not right");
    expect((await request(page, "/orders")).headers().location).toMatch(/^\/mfa(\?|$)/);
    expect(await shop.authenticators()).toEqual(["unverified"]);
  });

  await enterCode(page, totp(secret));
  await expect(page).toHaveURL(staffUrl("/"));
  expect(await shop.authenticators()).toEqual(["verified"]);

  await staffAccount(page, shop).click();
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(staffUrl("/login"));
  await enterPassword(page, `${staff}/login`, shop);
  await expect(page.getByRole("heading", { name: "Enter your code" })).toBeVisible();
  // A password must not be enough to replace the authenticator.
  await expect(page.getByRole("button", { name: "Set up authenticator" })).toHaveCount(0);
  await enterCode(page, totp(secret));
  await expect(page).toHaveURL(staffUrl("/"));
});
