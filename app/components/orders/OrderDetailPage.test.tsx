// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fieldUnder, renderInApp, type Submission } from "~/test/components-harness";
import OrderDetailPage from "./OrderDetailPage";

const pageData = {
  user: { id: "u1", email: "ann@shop.test" },
  userDetails: { name: "Ann", role: "User" },
  order: {
    id: 5,
    orderNumber: "O-105",
    status: "In_Production",
    totalPrice: "200.00",
    vendorPay: "140.00",
    poNumber: null,
    leadTime: null,
    deliveryDate: null,
    createdAt: "2026-03-02T17:00:00Z",
    updatedAt: "2026-03-02T17:00:00Z",
    attachments: [],
  },
  customer: null,
  vendor: null,
  lineItems: [],
  parts: [],
  vendors: [],
  notes: [],
  events: [],
  trackingNumbers: [],
  archivedLineItems: [],
  orderConfirmationEditableSlots: [],
  orderConfirmationRequiredAttachmentDocumentKinds: [],
};

function setup(respond?: (s: Submission) => unknown) {
  const app = renderInApp(<OrderDetailPage />, { pageData, respond });
  const sent = (intent: string) => app.submissions.filter((s) => s.fields.intent === intent);
  const edit = () =>
    app.user.click(
      screen.getByRole("heading", { name: "Order Information" }).parentElement!.querySelector("button")!,
    );
  return { ...app, sent, edit };
}

afterEach(() => vi.unstubAllGlobals());

// The whole page is slow to render on a busy machine.
describe("order page", { timeout: 20_000 }, () => {
  it("reloads its data a limited number of times after a status change", async () => {
    vi.stubGlobal("confirm", () => true);
    const page = setup();
    await page.user.click(screen.getByRole("button", { name: "Start Inspection" }));
    await waitFor(() => expect(page.sent("updateStatus")).toHaveLength(1));
    await waitFor(() => expect(page.revalidations()).toBe(2));
    expect(await page.keepsReloading()).toBe(false);
  });

  it("does not save Edit Order when Enter is pressed on Cancel", async () => {
    const page = setup();
    await page.edit();
    screen.getByRole("button", { name: "Cancel" }).focus();
    await page.user.keyboard("{Enter}");
    expect(screen.queryByText("Edit Order Information")).not.toBeInTheDocument();
    expect(page.sent("updateOrderInfo")).toHaveLength(0);
  });

  it("saves Edit Order when Enter is pressed in a field", async () => {
    const page = setup();
    await page.edit();
    await page.user.type(screen.getByLabelText("PO Number"), "PO-9{Enter}");
    await waitFor(() => expect(page.sent("updateOrderInfo")).toHaveLength(1));
    expect(page.sent("updateOrderInfo")[0].fields).toMatchObject({ poNumber: "PO-9", vendorPay: "140.00" });
  });

  it("opens Edit Order again with what was typed when it could not be saved", async () => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    const page = setup(() => ({ error: "Vendor pay is too large" }));
    await page.edit();
    await page.user.type(screen.getByLabelText("PO Number"), "PO-9");
    await page.user.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(await screen.findByLabelText("PO Number")).toHaveValue("PO-9");
    expect(alert).toHaveBeenCalledWith("Failed to update order: Vendor pay is too large");
  });

  it("does not open an empty Edit Order when the NDA change fails", async () => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    const page = setup(() => ({ error: "Database is busy" }));
    await page.user.click(screen.getByRole("button", { name: "Mark NDA required" }));
    await waitFor(() => expect(alert).toHaveBeenCalledWith("Failed to update the NDA requirement: Database is busy"));
    expect(screen.queryByText("Edit Order Information")).not.toBeInTheDocument();
  });

  it("keeps the Add Line Item dialog open with the reason until the line is saved", async () => {
    let answer: unknown = { error: "Order total is too large" };
    const page = setup(() => answer);
    await page.user.click(screen.getByRole("button", { name: "Add Line Item" }));
    const dialog = within(screen.getByRole("dialog"));
    await page.user.type(fieldUnder("Item Name"), "Freight");
    await page.user.type(fieldUnder("Unit Price ($)"), "80");
    await page.user.click(dialog.getByRole("button", { name: "Add Line Item" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("Order total is too large");
    expect(fieldUnder("Item Name")).toHaveValue("Freight");

    answer = { lineItem: { id: 1 } };
    await page.user.click(dialog.getByRole("button", { name: "Add Line Item" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(page.sent("createLineItem")).toHaveLength(2);
  });
});
