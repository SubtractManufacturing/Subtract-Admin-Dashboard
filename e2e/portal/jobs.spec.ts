/** What a signed-in shop sees and does with its own jobs. */
import type { Page } from "@playwright/test";
import { expect, open, test } from "./fixtures";

const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name, exact: true });
const tab = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Jobs" }).getByRole("link", { name, exact: true });
const job = (page: Page, orderNumber: string) =>
  page.getByRole("group", { name: `Job ${orderNumber}`, exact: true });

test("a shop opens its assigned job, reads the parts and goes back @mobile", async ({ page, shop }) => {
  await shop.login(page);
  await tab(page, "Current jobs").click();
  await expect(heading(page, "Current jobs")).toBeVisible();
  await expect(tab(page, "Current jobs")).toHaveAttribute("aria-current", "page");

  const card = job(page, shop.orderNumber);
  await expect(card.getByText("Assigned", { exact: true })).toBeVisible();
  await expect(card.getByText(shop.partName, { exact: true })).toBeVisible();
  await card.getByRole("link", { name: "View job" }).click();

  await expect(page).toHaveURL(`/v/${shop.accountId}/jobs/${shop.orderNumber}`);
  await expect(heading(page, shop.orderNumber)).toBeVisible();
  await expect(card.getByRole("heading", { level: 3, name: shop.partName })).toBeVisible();
  await expect(card.getByText(/^1 SKU · /)).toBeVisible();
  await expect(
    card.getByRole("list", { name: "Progress" }).getByRole("listitem").filter({ hasText: "Assigned" }),
  ).toHaveAttribute("aria-current", "step");
  // Production needs a setup photo first.
  await expect(card.getByRole("button", { name: "Start production" })).toBeDisabled();

  await page.getByRole("main").getByRole("link", { name: "Current jobs" }).click();
  await expect(page).toHaveURL(`/v/${shop.accountId}/current`);
  await expect(card).toBeVisible();
});

test("an assigned job is listed under Current jobs only @mobile", async ({ page, shop }) => {
  await shop.login(page);
  await expect(heading(page, "Job board")).toBeVisible();
  await expect(job(page, shop.orderNumber)).toHaveCount(0);

  await tab(page, "Past jobs").click();
  await expect(heading(page, "Past jobs")).toBeVisible();
  await expect(page.getByText("No jobs here yet.")).toBeVisible();

  await tab(page, "Current jobs").click();
  await expect(heading(page, "Current jobs")).toBeVisible();
  await expect(job(page, shop.orderNumber)).toBeVisible();

  await tab(page, "Job board").click();
  await expect(heading(page, "Job board")).toBeVisible();
  await expect(job(page, shop.orderNumber)).toHaveCount(0);
});

test("search finds a job by part name or order number", async ({ page, shop }) => {
  await shop.login(page);
  await open(page, `/v/${shop.accountId}/current`);
  const search = page.getByRole("searchbox", { name: "Search jobs" });
  const card = job(page, shop.orderNumber);

  for (const text of [shop.partName.toUpperCase(), shop.orderNumber.toLowerCase()]) {
    await search.fill("nothing is called this");
    await expect(page.getByText("No matching jobs.")).toBeVisible();
    await expect(card).toBeHidden();
    await search.fill(text);
    await expect(card).toBeVisible();
  }
});

test("Dibs moves a board job to Current jobs, pending approval @mobile", async ({ page, shop }) => {
  const orderNumber = await shop.publishJob();
  const card = job(page, orderNumber);
  const pending = card.getByText("Dibs · Pending approval", { exact: true });
  // The board is shared and shows 20 jobs at a time, so look for this one.
  const find = async (view: "board" | "current") => {
    await open(page, `/v/${shop.accountId}/${view}`);
    await page.getByRole("searchbox", { name: "Search jobs" }).fill(orderNumber);
  };
  await shop.login(page);
  await find("board");
  await card.getByRole("button", { name: "Dibs", exact: true }).click();
  await expect(page).toHaveURL(`/v/${shop.accountId}/jobs/${orderNumber}`);
  await expect(pending).toBeVisible();

  await find("board");
  await expect(page.getByText("No matching jobs.")).toBeVisible();
  await expect(card).toHaveCount(0);

  await find("current");
  await expect(pending).toBeVisible();

  // Loaded afresh, the job still waits for staff and cannot be worked on.
  await card.getByRole("link", { name: "View job" }).click();
  await expect(heading(page, orderNumber)).toBeVisible();
  await page.reload();
  await expect(pending).toBeVisible();
  await expect(tab(page, "Current jobs")).toHaveAttribute("aria-current", "page");
  await expect(card.getByRole("button", { name: "Dibs", exact: true })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Start production" })).toHaveCount(0);
  await expect(card.getByRole("list", { name: "Progress" })).toHaveCount(0);
  await expect(card.getByRole("region", { name: "Documents" })).toHaveCount(0);
});
