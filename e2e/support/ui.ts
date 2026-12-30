/** Shared ways to drive the UI. */
import { readFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";

import { expect, open } from "./fixtures";

type Scope = Page | Locator;

/**
 * A form control by its visible label. Most forms here render a `<label>` that
 * is not tied to its control, so `getByLabel` cannot find it; this takes the
 * first control after the label.
 */
export function field(scope: Scope, label: string | RegExp): Locator {
  return scope
    .locator("label")
    .filter({ hasText: typeof label === "string" ? new RegExp(`^\\s*${label}\\b`) : label })
    .locator("xpath=following::*[self::input or self::select or self::textarea][1]");
}

/** The front dialog: some dialogs open a second one on top. */
export const dialog = (page: Page, title: string | RegExp) =>
  page
    .getByRole("dialog")
    .filter({ has: page.getByRole("heading", { level: 2, name: title }) })
    .last();

/** The tile under a heading such as "Quote Value" or "Order Status". */
export const card = (page: Page, heading: string) =>
  page.getByRole("heading", { name: heading, exact: true, level: 3 }).locator("xpath=..");

/** Runs `action` and answers the browser confirm it raises with OK. */
export async function confirming(page: Page, action: () => Promise<unknown>): Promise<string> {
  const message = new Promise<string>((resolve) =>
    page.once("dialog", (prompt) => {
      resolve(prompt.message());
      void prompt.accept();
    }),
  );
  await action();
  return message;
}

/**
 * Some edits show at once and are saved behind the scenes. Waits for the save,
 * which a reload would otherwise cut off.
 */
export async function saved(page: Page, action: () => Promise<unknown>) {
  const response = page.waitForResponse((reply) => reply.request().method() === "POST");
  await action();
  expect((await response).ok()).toBe(true);
}

/** Clicks a price or quantity in a line item, types a new one and saves it. */
export async function editCell(page: Page, item: string, shown: string, value: string) {
  const row = lineItem(page, item);
  await row.getByRole("button", { name: shown, exact: true }).click();
  await row.locator("input:not([type=file])").fill(value);
  await saved(page, () => page.keyboard.press("Enter"));
}

export async function addLineItem(
  page: Page,
  item: { name: string; quantity: string; unitPrice: string },
) {
  await page.getByRole("button", { name: "Add Line Item" }).click();
  const form = dialog(page, "Add Line Item");
  await form.getByPlaceholder("Enter line item name").fill(item.name);
  await field(form, "Quantity").fill(item.quantity);
  await field(form, "Unit Price").fill(item.unitPrice);
  await form.getByRole("button", { name: "Add Line Item" }).click();
  await expect(form).toBeHidden();
}

export const lineItem = (page: Page, name: string) => page.getByRole("row").filter({ hasText: name });

/** Uploads through the page's "Upload File" button and file chooser. */
export async function uploadAttachment(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload File" }).click();
  await (await chooser).setFiles(file);
  await expect(attachment(page, file.name)).toBeVisible();
}

/** The row of one uploaded file, with its Download and Delete buttons. */
export const attachment = (page: Page, fileName: string) =>
  page
    .getByText(fileName, { exact: true })
    .locator("xpath=ancestor::div[.//button[@title='Download']][1]");

/**
 * Generates the quote PDF from inside the send dialog and sends the email.
 * After a revision the dialog offers to regenerate the outdated PDF instead.
 */
export async function sendQuote(page: Page, generate: "Generate PDF" | "Regenerate" = "Generate PDF") {
  await page.getByRole("button", { name: "Send Quote" }).click();
  const send = dialog(page, "Send Quote Email");
  await send.getByRole("button", { name: generate }).click();
  await dialog(page, "Generate Quote PDF").getByRole("button", { name: "Generate PDF" }).click();
  await expect(send.getByText("outdated")).toBeHidden({ timeout: 30_000 });
  await expect(send.getByRole("button", { name: /^Quote-.*\.pdf$/ }).first()).toBeVisible({ timeout: 30_000 });
  await send.getByRole("button", { name: "Send quote email" }).click();
  await expect(send).toBeHidden({ timeout: 20_000 });
}

/** Moves a hidden row into view: the lists only show the newest rows. */
export async function searchList(page: Page, path: string, text: string) {
  await open(page, path);
  await page.getByRole("searchbox", { name: "Search" }).fill(text);
  if (path === "/vendors") return; // Filters in the page, as you type.
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/[?&]q=/);
}

/** Clicks Download on an uploaded file and reads what the browser saved. */
export async function downloadAttachment(page: Page, fileName: string): Promise<Buffer> {
  const download = page.waitForEvent("download");
  await attachment(page, fileName).getByRole("button", { name: "Download" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(fileName);
  return readFile(await file.path());
}

/** The words on the first page of a PDF. */
export async function pdfText(data: Buffer): Promise<string> {
  const mupdf = await import("mupdf");
  const text = mupdf.Document.openDocument(data, "application/pdf").loadPage(0).toStructuredText();
  return text.asText().replace(/\s+/g, " ");
}
