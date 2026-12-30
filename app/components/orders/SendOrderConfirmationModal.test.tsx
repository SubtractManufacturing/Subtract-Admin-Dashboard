// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import { deferred, renderInApp, type Submission } from "~/test/components-harness";
import SendOrderConfirmationModal from "./SendOrderConfirmationModal";

type Props = ComponentProps<typeof SendOrderConfirmationModal>;

const order = { id: 5, orderNumber: "O-105", updatedAt: "2026-03-05T12:00:00Z" };
const customer = { email: "buyer@acme.test", displayName: "Acme" };
const noSlots: Props["editableSlots"] = [];
const pdf = (id: string, documentKind: string | null, createdAt = "2026-03-10T00:00:00Z") => ({
  id,
  fileName: `${id}.pdf`,
  fileSize: 1024,
  documentKind,
  createdAt,
});
const files = [
  pdf("confirmation-1", "order_confirmation", "2026-03-01T00:00:00Z"),
  pdf("confirmation-2", "order_confirmation"),
  pdf("vendor-po", "purchase_order"),
];
const requiresConfirmation: Props["requiredAttachmentDocumentKinds"] = ["order_confirmation"];

const sends = (submissions: Submission[]) => submissions.filter((s) => s.fields.intent === "emailQueue");

function setup({ attachments: initialFiles = files, ...props }: Partial<Props> = {}, respond: (s: Submission) => unknown = () => ({ success: true })) {
  const onSendSuccess = vi.fn();
  let refresh: (added?: typeof files) => void = () => {};
  function Page() {
    const [open, setOpen] = useState(true);
    const [attachments, setAttachments] = useState(initialFiles);
    // A page refresh brings the same files in a new array.
    refresh = (added = []) => setAttachments((current) => [...current, ...added]);
    return open ? (
      <SendOrderConfirmationModal
        order={order}
        customer={customer}
        defaultSubject="Order O-105 confirmed"
        editableSlots={noSlots}
        requiredAttachmentDocumentKinds={requiresConfirmation}
        onSendSuccess={onSendSuccess}
        {...props}
        attachments={attachments}
        isOpen
        onClose={() => setOpen(false)}
      />
    ) : null;
  }
  const app = renderInApp(<Page />, {
    respond: (s) => (s.fields.intent === "emailPreview" ? { html: "<p>hi</p>" } : respond(s)),
  });
  return { ...app, onSendSuccess, refreshPage: (added?: typeof files) => act(() => refresh(added)), send: () => app.user.click(screen.getByRole("button", { name: "Send confirmation email" })) };
}

describe("SendOrderConfirmationModal", () => {
  it("sends the newest confirmation only; the vendor's purchase order is never preselected", async () => {
    const page = setup();
    expect(screen.getByText("buyer@acme.test")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /vendor-po\.pdf/ })).not.toBeChecked();
    await page.send();

    await waitFor(() => expect(page.onSendSuccess).toHaveBeenCalledWith({ delivery: "queued" }));
    const [send] = sends(page.submissions);
    expect(send.path).toBe("/orders/O-105");
    expect(send.fields).toMatchObject({
      contextKey: "order_confirmation",
      entityType: "order",
      entityId: "5",
      subject: "Order O-105 confirmed",
    });
    expect(send.form.getAll("attachmentId")).toEqual(["confirmation-2"]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("names every missing document and does not send", async () => {
    const page = setup({ attachments: [], requiredAttachmentDocumentKinds: ["order_confirmation", "invoice"] });
    await page.send();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Attach Order confirmation and Invoice before sending.",
    );
    expect(sends(page.submissions)).toHaveLength(0);
  });

  it.each([
    ["order_confirmation", "Generate order confirmation", "orderConfirmationGenerateDisabled", /require a customer/],
    ["invoice", "Generate invoice", "invoiceGenerateDisabled", /require a customer/],
    ["packing_slip", "Generate packing slip", "packingSlipGenerateDisabled", /require a customer/],
    ["purchase_order", "Generate purchase order", "purchaseOrderGenerateDisabled", /require a vendor/],
  ] as const)("offers to create a missing %s, unless the order cannot have one", async (kind, label, flag, reason) => {
    const onRequestGenerateForDocumentKind = vi.fn();
    const props = { attachments: [], requiredAttachmentDocumentKinds: [kind], onRequestGenerateForDocumentKind };
    const allowed = setup(props);
    await allowed.user.click(screen.getByRole("button", { name: label }));
    expect(onRequestGenerateForDocumentKind).toHaveBeenCalledWith(kind);
    allowed.unmount();

    setup({ ...props, [flag]: true });
    expect(screen.getByRole("button", { name: label })).toBeDisabled();
    expect(screen.getByRole("button", { name: label })).toHaveAttribute("title", expect.stringMatching(reason));
  });

  it("does not offer to create documents the order page cannot make", () => {
    setup({
      attachments: [],
      requiredAttachmentDocumentKinds: ["quote"],
      onRequestGenerateForDocumentKind: vi.fn(),
    });
    expect(screen.getByText("No Quote PDF selected")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Generate/ })).not.toBeInTheDocument();
  });

  it("sends one email for a double click and shows a refusal without closing", async () => {
    const answer = deferred<unknown>();
    const page = setup({}, () => answer.promise);
    await page.user.dblClick(screen.getByRole("button", { name: "Send confirmation email" }));
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
    await act(async () => answer.resolve({ error: "Customer has no email" }));
    expect(await screen.findByText("Customer has no email")).toBeVisible();
    expect(sends(page.submissions)).toHaveLength(1);
    expect(page.onSendSuccess).not.toHaveBeenCalled();
  });

  it("keeps the chosen version through a page refresh", async () => {
    const page = setup();
    await page.user.click(screen.getByRole("radio", { name: /confirmation-1\.pdf/ }));
    page.refreshPage();
    await page.send();
    await waitFor(() => expect(sends(page.submissions)).toHaveLength(1));
    expect(sends(page.submissions)[0].form.getAll("attachmentId")).toEqual(["confirmation-1"]);
  });

  it("leaves a removed document out after a page refresh, and picks up one made since", async () => {
    const page = setup();
    await page.user.click(screen.getByTitle("Remove from email"));
    page.refreshPage();
    expect(screen.getByText("No Order confirmation selected")).toBeVisible();
    page.refreshPage([pdf("confirmation-3", "order_confirmation", "2026-03-11T00:00:00Z")]);
    await page.send();
    await waitFor(() => expect(sends(page.submissions)).toHaveLength(1));
    expect(sends(page.submissions)[0].form.getAll("attachmentId")).toEqual(["confirmation-3"]);
  });

  it("reloads the page once after an upload", async () => {
    const page = setup({}, () => ({ success: true, attachmentId: "a1" }));
    await page.user.upload(screen.getByLabelText("Add attachment"), new File(["x"], "extra.pdf"));
    await waitFor(() => expect(page.revalidations()).toBeGreaterThan(0));
    expect(await page.keepsReloading()).toBe(false);
  });
});
