// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deferred, renderInApp, type Submission } from "~/test/components-harness";
import JobBoardModal from "./JobBoardModal";

type Props = ComponentProps<typeof JobBoardModal>;

const part = {
  partId: "p1",
  partName: "Bracket",
  quantity: 3,
  thumbnailUrl: null,
  hasThumbnail: false,
  hasCad: false,
  cadFileName: null,
  drawings: [{ id: "d1", fileName: "bracket.pdf" }],
};
const orderInput: Props["orderInput"] = {
  orderNumber: "O-105",
  ndaRequired: false,
  deliveryDate: null,
  leadTime: null,
  shopPay: "700.00",
  generalNotes: null,
  parts: [],
  attachments: [],
};
const textSent = { messageId: "m1", group: "text", fileNames: [] };
const partialFailure = {
  intent: "postJobBoard",
  ok: false,
  error: "Discord rejected a file",
  failedGroup: "cad",
  failedMessageIndex: 1,
  sentMessages: [textSent],
};

function setup(respond: (s: Submission) => unknown, props: Partial<Props> = {}) {
  const onOpenPartViewer = vi.fn();
  function Page() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open</button>
        {open && (
          <JobBoardModal
            orderNumber="O-105"
            orderInput={orderInput}
            partPreviews={[part]}
            attachments={[{ id: "a1", fileName: "customer-po.pdf" }, { id: "a2", fileName: "spec.pdf" }]}
            webhookConfigured
            notifyRoleId={null}
            onOpenPartViewer={onOpenPartViewer}
            {...props}
            isOpen
            onClose={() => setOpen(false)}
          />
        )}
      </>
    );
  }
  const app = renderInApp(<Page />, { respond });
  const click = (name: string) => app.user.click(screen.getByRole("button", { name }));
  return { ...app, click, onOpenPartViewer, text: () => screen.getByRole("textbox", { name: "Post text" }) };
}

afterEach(() => vi.unstubAllGlobals());

describe("JobBoardModal", () => {
  it("offers the order's files unticked and posts only the ticked ones", async () => {
    const page = setup(() => ({ intent: "postJobBoard", ok: true, sentMessages: [textSent] }));
    expect(screen.getByRole("checkbox", { name: "customer-po.pdf" })).not.toBeChecked();
    expect(screen.getByText("CAD: Missing current revision")).toBeVisible();
    await page.user.click(screen.getByRole("checkbox", { name: "spec.pdf" }));
    await page.user.type(page.text(), " Please hurry");
    await page.click("Send to Board");

    expect(await screen.findByText("Posted to Job Board")).toBeVisible();
    const [post] = page.submissions;
    expect(JSON.parse(post.fields.selectedAttachmentIds)).toEqual(["a2"]);
    expect(post.fields).toMatchObject({ intent: "postJobBoard", startAtMessageIndex: "0" });
    expect(post.fields.postText).toMatch(/Please hurry$/);
    expect(post.fields).not.toHaveProperty("priorSentMessages");
    await waitFor(() => expect(page.revalidations()).toBe(2));
    expect(await page.keepsReloading()).toBe(false);
  });

  it("posts once for a double click", async () => {
    const answer = deferred<unknown>();
    const page = setup(() => answer.promise);
    await page.user.dblClick(screen.getByRole("button", { name: "Send to Board" }));
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Mark as sent" })).toBeDisabled();
    await act(async () => answer.resolve({ intent: "postJobBoard", ok: true, sentMessages: [] }));
    await screen.findByText("Posted to Job Board");
    expect(page.submissions).toHaveLength(1);
  });

  it("retries from the message that failed, naming what is already on Discord", async () => {
    let failing = true;
    const page = setup(() => (failing ? partialFailure : { intent: "postJobBoard", ok: true, sentMessages: [] }));
    await page.click("Send to Board");
    expect(await screen.findByText("Discord rejected a file")).toBeVisible();
    expect(screen.getByText("Failed at: CAD files")).toBeVisible();
    failing = false;
    await page.click("Retry from failed group");
    await screen.findByText("Posted to Job Board");
    expect(page.submissions[1].fields.startAtMessageIndex).toBe("1");
    expect(JSON.parse(page.submissions[1].fields.priorSentMessages)).toEqual([textSent]);
  });

  it("asks before Close throws away the retry progress", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const page = setup(() => partialFailure);
    await page.click("Send to Board");
    await screen.findByText("Discord rejected a file");
    await page.click("Close");
    expect(confirm).toHaveBeenCalledOnce();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    confirm.mockReturnValue(true);
    await page.click("Close");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.fails("BUG: Escape throws away the retry progress without asking, so the next send posts everything twice", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const page = setup(() => partialFailure);
    await page.click("Send to Board");
    await screen.findByText("Discord rejected a file");
    await page.user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it.fails("BUG: a refused retry forgets what was already posted and starts again from the first message", async () => {
    // The action answers a refusal (webhook removed, order no longer eligible) with index 0 and no messages.
    const refusal = { ...partialFailure, error: "Job Board webhook is not configured", failedGroup: "text", failedMessageIndex: 0, sentMessages: [] };
    const answers = [partialFailure, refusal, { intent: "postJobBoard", ok: true, sentMessages: [] }];
    const page = setup(() => answers.shift());
    await page.click("Send to Board");
    await screen.findByText("Discord rejected a file");
    await page.click("Retry from failed group");
    await screen.findByText("Job Board webhook is not configured");
    await page.click("Retry from failed group");
    await screen.findByText("Posted to Job Board");
    expect(page.submissions[2].fields.startAtMessageIndex).toBe("1");
  });

  it("marks the order as sent without posting and closes", async () => {
    const page = setup(() => ({ intent: "markJobBoardAsSent", ok: true }), { webhookConfigured: false });
    expect(screen.getByRole("button", { name: "Send to Board" })).toBeDisabled();
    await page.click("Mark as sent");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(page.submissions.map((s) => s.fields.intent)).toEqual(["markJobBoardAsSent"]);
  });

  it.fails("BUG: a failed Mark as sent shows nothing", async () => {
    const page = setup(() => ({ intent: "markJobBoardAsSent", ok: false, error: "Order is not waiting for a shop" }));
    await page.click("Mark as sent");
    expect(await screen.findByText("Order is not waiting for a shop")).toBeVisible();
  });

  it("does not send more than Discord accepts", () => {
    const page = setup(() => ({}));
    fireEvent.change(page.text(), { target: { value: "x".repeat(2000) } });
    expect(screen.getByRole("button", { name: "Send to Board" })).toBeEnabled();
    fireEvent.change(page.text(), { target: { value: "x".repeat(2001) } });
    expect(screen.getByText(/2001 \/ 2000 characters — over Discord limit/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Send to Board" })).toBeDisabled();
  });

  it("opens the viewer of the part whose picture is clicked", async () => {
    const page = setup(() => ({}));
    await page.click("No thumb");
    expect(page.onOpenPartViewer).toHaveBeenCalledWith("p1");
  });
});
