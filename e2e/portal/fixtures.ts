/**
 * Import `test` and `expect` from here, not from @playwright/test.
 *
 * `shop` is a new vendor with a portal sign-in, one assigned Pending job with
 * one part, and a second vendor whose job it must never see. Each test gets its
 * own, and it is removed afterwards even when the test fails.
 */
import { test as base, expect, type Page } from "@playwright/test";
import { eq } from "drizzle-orm";

import { portalMemberships, users } from "../../app/lib/db/schema";
import {
  addAuthenticator,
  addBoardJob,
  addShop,
  addStaff,
  authenticators,
  connect,
  newShop,
  removeShop,
  type Database,
  type ShopData,
} from "./shop";

type Shop = Pick<
  ShopData,
  | "userId"
  | "accountId"
  | "name"
  | "email"
  | "password"
  | "orderNumber"
  | "partName"
  | "otherAccountId"
  | "otherOrderNumber"
> & {
  /** Signs in through the login page and ends on the job board. */
  login: (page: Page) => Promise<void>;
  /** Ends this person's membership, as staff can at any moment. */
  revoke: () => Promise<void>;
  /** Posts an open job to the board and returns its order number. */
  publishJob: () => Promise<string>;
  /** Makes the same person active staff, without an authenticator. */
  joinStaff: () => Promise<void>;
  /** Disables the staff record, as an Admin can at any moment. */
  disableStaff: () => Promise<void>;
  /** Sets up an authenticator app and returns its secret. */
  addAuthenticator: () => Promise<string>;
  /** The status of each authenticator Supabase holds for this person. */
  authenticators: () => Promise<string[]>;
};

export const test = base.extend<{ shop: Shop }, { database: Database }>({
  database: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const { db, close } = connect();
      await use(db);
      await close();
    },
    { scope: "worker" },
  ],
  shop: [
    async ({ database }, use) => {
      const shop = newShop();
      try {
        await addShop(database, shop);
        await use({
          ...shop,
          async login(page) {
            await open(page, "/portal/login");
            await page.getByLabel("Email").fill(shop.email);
            await page.getByLabel("Password").fill(shop.password);
            await page.getByRole("button", { name: "Sign in" }).click();
            await page.waitForURL(`/v/${shop.accountId}/board`);
            await hydrated(page);
          },
          async revoke() {
            await database
              .update(portalMemberships)
              .set({ revokedAt: new Date() })
              .where(eq(portalMemberships.accountId, shop.accountId));
          },
          publishJob: () => addBoardJob(database, shop),
          joinStaff: () => addStaff(database, shop),
          async disableStaff() {
            await database.update(users).set({ status: "disabled" }).where(eq(users.id, shop.userId));
          },
          addAuthenticator: () => addAuthenticator(shop),
          authenticators: () => authenticators(shop),
        });
      } finally {
        await removeShop(database, shop);
      }
    },
    { timeout: 60_000 },
  ],
});

/** Before Remix hydrates, a click does nothing or reloads the whole page. */
async function hydrated(page: Page) {
  await page.waitForFunction(() => {
    const element = document.querySelector("main, form") ?? document.body;
    return Object.keys(element).some((key) => key.startsWith("__reactFiber"));
  });
}

/** Goes to `path` and waits until the page responds to input. */
export async function open(page: Page, path: string) {
  const response = await page.goto(path);
  // Refusals such as a 404 can be plain text, which never hydrates.
  if (response?.ok()) await hydrated(page);
  return response;
}

/**
 * Requests a URL as the signed-in browser, without following redirects. A
 * refusal here is not logged as a browser error. Node may not resolve
 * *.localhost as browsers do, so this connects to localhost and names the host.
 */
export async function request(page: Page, path: string, method: "GET" | "POST" = "GET") {
  const url = new URL(path, page.url());
  const headers = {
    Host: url.host,
    Cookie: (await page.context().cookies(url.href))
      .map(({ name, value }) => `${name}=${value}`)
      .join("; "),
  };
  if (url.hostname.endsWith(".localhost")) url.hostname = "localhost";
  return page.request.fetch(url.href, { method, headers, maxRedirects: 0 });
}

export { expect };
