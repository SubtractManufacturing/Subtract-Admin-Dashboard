// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import { deferred, renderInApp, type Submission } from "~/test/components-harness";
import SendQuoteEmailModal from "./SendQuoteEmailModal";

type Props = ComponentProps<typeof SendQuoteEmailModal>;

const MB = 1024 * 1024;
const attachment = (id: string, overrides: Partial<Props["attachments"][number]> = {}) => ({
  id,
  fileName: `${id}.pdf`,
  fileSize: MB,
  documentKind: null,
  createdAt: "2026-03-10T12:00:00Z",
  contentType: "application/pdf",
  ...overrides,
});
const newQuotePdf = attachment("quote-v2", { documentKind: "quote" });
const oldQuotePdf = attachment("quote-v1", { documentKind: "quote", createdAt: "2026-03-01T12:00:00Z" });
const drawing = attachment("drawing");

const customer = { email: "buyer@acme.test", displayName: "Acme" };
const defaultAttachments = [newQuotePdf, oldQuotePdf, drawing];
const noSlots: Props["editableSlots"] = [];
const requiredKinds: Props["requiredAttachmentDocumentKinds"] = ["quote"];

const sends = (submissions: Submission[]) =>
  submissions.filter((s) => s.fields.intent === "emailQueue");

function setup(props: Partial<Props> = {}, options: Parameters<typeof renderInApp>[1] = {}) {
  const onSendSuccess = vi.fn();
  const quote = {
    id: 42,
    quoteNumber: "Q-42",
    updatedAt: "2026-03-05T12:00:00Z",
  } as Props["quote"];

  let update: (next: Partial<Props>) => void = () => {};
  function Page() {
    const [open, setOpen] = useState(true);
    const [overrides, setOverrides] = useState(props);
    update = (next) => act(() => setOverrides((prev) => ({ ...prev, ...next })));
    return (
      <>
        <button onClick={() => setOpen(true)}>Send email</button>
        {/* QuoteDetailPage mounts it only while open */}
        {open && (
          <SendQuoteEmailModal
            quote={quote}
            customer={customer}
            attachments={defaultAttachments}
            defaultSubject="Your quote Q-42"
            editableSlots={noSlots}
            requiredAttachmentDocumentKinds={requiredKinds}
            onSendSuccess={onSendSuccess}
            {...overrides}
            isOpen
            onClose={() => setOpen(false)}
          />
        )}
      </>
    );
  }
  const app = renderInApp(<Page />, {
    ...options,
    respond: (s) =>
      s.fields.intent === "emailPreview"
        ? { subject: s.fields.subject, html: "<html><body><p>Preview body</p></body></html>" }
        : (options.respond?.(s) ?? { success: true, delivery: "queued" }),
  });
  return {
    ...app,
    onSendSuccess,
    update: (next: Partial<Props>) => update(next),
    sendButton: () => screen.getByRole("button", { name: /^(Send quote email|Sending…)$/ }),
  };
}

describe("SendQuoteEmailModal: what the customer gets", () => {
  it("shows the recipient and sends the newest quote PDF by default", async () => {
    const page = setup();
    expect(screen.getByText("buyer@acme.test")).toBeVisible();
    await page.user.click(page.sendButton());

    await waitFor(() => expect(page.onSendSuccess).toHaveBeenCalledWith({ delivery: "queued" }));
    const [send] = sends(page.submissions);
    expect(send.path).toBe("/quotes/42");
    expect(send.fields).toMatchObject({
      subject: "Your quote Q-42",
      entityType: "quote",
      entityId: "42",
    });
    expect(send.form.getAll("attachmentId")).toEqual(["quote-v2"]);
    expect(send.fields).not.toHaveProperty("cc");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("sends the edited subject, CC and extra files that were picked", async () => {
    const page = setup();
    await page.user.click(screen.getByRole("button", { name: "+ CC" }));
    await page.user.type(screen.getByPlaceholderText("comma-separated addresses"), "boss@acme.test");
    fireEvent.change(screen.getByDisplayValue("Your quote Q-42"), { target: { value: "Revised quote" } });
    await page.user.click(screen.getByRole("checkbox", { name: /drawing\.pdf/ }));
    await page.user.click(page.sendButton());

    await waitFor(() => expect(sends(page.submissions)).toHaveLength(1));
    const [send] = sends(page.submissions);
    expect(send.fields).toMatchObject({ subject: "Revised quote", cc: "boss@acme.test" });
    expect(send.form.getAll("attachmentId")).toEqual(["quote-v2", "drawing"]);
  });

  it("previews and sends text edited inside the preview", async () => {
    const page = setup({
      editableSlots: [
        { id: "intro", type: "plainText", adminLabel: "Intro", templateValue: "Hello" },
        { id: "closing", type: "markdown", adminLabel: "Closing", templateValue: "Thanks" },
      ],
    });
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "__slot_edit", slotId: "intro", value: "Hi Bob" } }),
      );
    });
    expect(await screen.findByTitle("Email preview", {}, { timeout: 5000 })).toBeInTheDocument();
    const preview = page.submissions.find((s) => s.fields.intent === "emailPreview")!;
    expect(preview.fields).toMatchObject({ "slot.intro": "Hi Bob", "slot.closing": "Thanks" });

    await page.user.click(page.sendButton());
    await waitFor(() => expect(sends(page.submissions)).toHaveLength(1));
    expect(sends(page.submissions)[0].fields).toMatchObject({
      "slot.intro": "Hi Bob",
      "slot.closing": "Thanks",
    });
  });

  it("lets the operator switch to an older version of the PDF", async () => {
    const page = setup({ attachments: [newQuotePdf, attachment("quote-v1b", { documentKind: "quote", createdAt: "2026-03-08T00:00:00Z" })] });
    await page.user.click(screen.getByRole("radio", { name: /quote-v1b\.pdf/ }));
    await page.user.click(page.sendButton());
    await waitFor(() => expect(sends(page.submissions)).toHaveLength(1));
    expect(sends(page.submissions)[0].form.getAll("attachmentId")).toEqual(["quote-v1b"]);
  });

  it("keeps the chosen PDF version when the page refreshes", async () => {
    const older = attachment("quote-v1b", { documentKind: "quote", createdAt: "2026-03-08T00:00:00Z" });
    const page = setup({ attachments: [newQuotePdf, older] });
    await page.user.click(screen.getByRole("radio", { name: /quote-v1b\.pdf/ }));
    // e.g. after "Add attachment", or while parts are still converting
    page.update({ attachments: [{ ...newQuotePdf }, { ...older }] });
    await page.user.click(page.sendButton());
    await waitFor(() => expect(sends(page.submissions)).toHaveLength(1));
    expect(sends(page.submissions)[0].form.getAll("attachmentId")).toEqual(["quote-v1b"]);
  });
});

it("switches to a PDF that was generated while the dialog was open", async () => {
  const page = setup({ attachments: [oldQuotePdf] });
  await page.user.click(screen.getByRole("checkbox", { name: /Send anyway/ }));
  page.update({ attachments: [newQuotePdf, oldQuotePdf] });
  await page.user.click(page.sendButton());
  await waitFor(() => expect(sends(page.submissions)).toHaveLength(1));
  expect(sends(page.submissions)[0].form.getAll("attachmentId")).toEqual(["quote-v2"]);
});

describe("SendQuoteEmailModal: guards", () => {
  it("does not send without the required quote PDF", async () => {
    const page = setup({ attachments: [drawing] });
    expect(screen.getByRole("button", { name: "Generate PDF" })).toBeVisible();
    await page.user.click(page.sendButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(/^Attach .*quote.* before sending/i);
    expect(sends(page.submissions)).toHaveLength(0);
  });

  it("does not send after the required PDF is taken off the email", async () => {
    const page = setup();
    await page.user.click(screen.getByTitle("Remove from email"));
    await page.user.click(page.sendButton());
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(sends(page.submissions)).toHaveLength(0);
  });

  it("asks to confirm a PDF older than the quote's last change", async () => {
    const page = setup({ attachments: [oldQuotePdf] });
    expect(screen.getByText("outdated")).toBeVisible();
    expect(page.sendButton()).toBeDisabled();
    await page.user.click(screen.getByRole("checkbox", { name: /Send anyway/ }));
    await page.user.click(page.sendButton());
    await waitFor(() => expect(sends(page.submissions)).toHaveLength(1));
  });

  it("asks again when another outdated version is picked after confirming", async () => {
    const page = setup({
      attachments: [oldQuotePdf, attachment("quote-v0", { documentKind: "quote", createdAt: "2026-02-01T00:00:00Z" })],
    });
    await page.user.click(screen.getByRole("checkbox", { name: /Send anyway/ }));
    await page.user.click(screen.getByRole("radio", { name: /quote-v0\.pdf/ }));
    expect(page.sendButton()).toBeDisabled();
  });

  it("does not let attachments go over 10 MB", async () => {
    const page = setup({
      attachments: [
        { ...newQuotePdf, fileSize: 6 * MB },
        attachment("small", { fileSize: 4 * MB }),
        attachment("big", { fileSize: 4 * MB + 1 }),
      ],
    });
    expect(screen.getByRole("checkbox", { name: /big\.pdf/ })).toBeDisabled();
    await page.user.click(screen.getByRole("checkbox", { name: /small\.pdf/ }));
    expect(screen.getByText("10.00 MB / 10 MB")).toBeVisible();
    expect(page.sendButton()).toBeEnabled();
  });

  it("blocks sending when the required PDF alone is over 10 MB", () => {
    const page = setup({ attachments: [{ ...newQuotePdf, fileSize: 11 * MB }] });
    expect(screen.getByText("Exceeds 10 MB limit")).toBeVisible();
    expect(page.sendButton()).toBeDisabled();
  });
});

describe("SendQuoteEmailModal: double submit, failure and reopening", () => {
  it("sends one email for a double click", async () => {
    const answer = deferred<unknown>();
    const page = setup({}, { respond: () => answer.promise });
    await page.user.dblClick(page.sendButton());
    expect(page.sendButton()).toBeDisabled();
    await act(async () => answer.resolve({ success: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sends(page.submissions)).toHaveLength(1);
  });

  it("shows a refusal, stays open, and retries with the same idempotency key", async () => {
    const answers = [{ error: "Mail server down" }, { success: true, delivery: "awaiting_approval" }];
    const page = setup({}, { respond: () => answers.shift() });
    await page.user.click(page.sendButton());
    expect(await screen.findByText("Mail server down")).toBeVisible();
    expect(page.onSendSuccess).not.toHaveBeenCalled();

    await waitFor(() => expect(page.sendButton()).toBeEnabled());
    await page.user.click(page.sendButton());
    await waitFor(() => expect(page.onSendSuccess).toHaveBeenCalledWith({ delivery: "awaiting_approval" }));
    const [first, second] = sends(page.submissions).map((s) => s.fields.idempotencyKey);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toBe(first);
  });

  it("forgets subject, CC and extra files when closed and opened again", async () => {
    const page = setup();
    await page.user.click(screen.getByRole("checkbox", { name: /drawing\.pdf/ }));
    fireEvent.change(screen.getByDisplayValue("Your quote Q-42"), { target: { value: "Oops" } });
    await page.user.click(screen.getByRole("button", { name: "Cancel" }));
    await page.user.click(screen.getByRole("button", { name: "Send email" }));
    expect(screen.getByDisplayValue("Your quote Q-42")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /drawing\.pdf/ })).not.toBeChecked();
  });

  it("uploads an extra file to the quote and reports a failed upload", async () => {
    const page = setup({}, { respond: () => ({ error: "File type not allowed" }) });
    const input = within(screen.getByRole("dialog")).getByLabelText("Add attachment");
    await page.user.upload(input, new File(["x"], "extra.txt"));
    expect(await screen.findByText("File type not allowed")).toBeVisible();
    expect(page.submissions.find((s) => s.fields.intent === "uploadAttachment")).toMatchObject({
      path: "/quotes/42",
      fields: { file: "extra.txt" },
    });
  });

  it("reloads the page once for an uploaded file", async () => {
    const page = setup({}, { respond: () => ({ success: true, attachmentId: "a1" }) });
    await page.user.upload(
      within(screen.getByRole("dialog")).getByLabelText("Add attachment"),
      new File(["x"], "extra.pdf"),
    );
    await waitFor(() => expect(page.revalidations()).toBeGreaterThan(0));
    expect(await page.keepsReloading()).toBe(false);
  });
});
