/** Someone with a portal sign-in accepts an invitation to a second shop. */
import { createHash, randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { eq } from "drizzle-orm";

import { accounts, organizations, portalInvitations } from "../../app/lib/db/schema";
import { expect, open, test } from "./fixtures";

// These would keep a copy of the invitation link.
test.use({ trace: "off", screenshot: "off", video: "off" });

const account = (page: Page) => page.getByRole("button", { name: /^Account for / });

/** Not `page.goto`: its step title and errors would put the token in the report. */
async function openInvitation(page: Page, token: string) {
  const arrived = page.waitForEvent("framenavigated");
  await page.evaluate((value) => location.assign(`/portal/invite#token=${value}`), token);
  await arrived;
}

/** Uses the account menu of the shop `from`. */
async function switchAccount(page: Page, from: string, name: string) {
  await open(page, `/v/${from}/current`);
  await account(page).click();
  await page.getByRole("link", { name: "Switch account" }).click();
  await page.getByRole("link", { name }).click();
}

test("an invitation adds a second shop to an existing sign-in, once", async ({ page, shop, database }) => {
  const [other] = await database
    .select({ name: organizations.name })
    .from(accounts)
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .where(eq(accounts.id, shop.otherAccountId));
  // As issueInvite saves it, without the email. The `shop` fixture removes it.
  const token = randomUUID();
  await database.insert(portalInvitations).values({
    accountId: shop.otherAccountId,
    email: shop.email,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    expiresAt: new Date(Date.now() + 60 * 60_000),
  });
  const ownBoard = `/v/${shop.accountId}/board`;
  const otherBoard = `/v/${shop.otherAccountId}/board`;

  await shop.login(page);
  await openInvitation(page, token);
  await expect(page.getByRole("heading", { name: `Join ${other.name}`, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Accept invitation" }).click();
  await expect(page).toHaveURL(otherBoard);

  await test.step("both shops can be chosen", async () => {
    await switchAccount(page, shop.otherAccountId, shop.name);
    await expect(page).toHaveURL(ownBoard);
    await expect(account(page)).toContainText(shop.name);

    await switchAccount(page, shop.accountId, other.name);
    await expect(page).toHaveURL(otherBoard);
    await open(page, `/v/${shop.otherAccountId}/jobs/${shop.otherOrderNumber}`);
    await expect(page.getByRole("heading", { level: 1, name: shop.otherOrderNumber, exact: true })).toBeVisible();
  });

  await test.step("the invitation does not work twice", async () => {
    await openInvitation(page, token);
    await expect(page.getByRole("heading", { name: "Invitation unavailable" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Accept invitation" })).toHaveCount(0);
  });

  await test.step("losing the first shop leaves the second", async () => {
    await shop.revoke();
    await open(page, ownBoard);
    await expect(page.getByRole("heading", { name: "You don’t have access to this account" })).toBeVisible();
    // With one shop left, the chooser goes straight to it.
    await page.getByRole("link", { name: "Choose another account" }).click();
    await expect(page).toHaveURL(otherBoard);
    await expect(account(page)).toContainText(other.name);
  });
});
