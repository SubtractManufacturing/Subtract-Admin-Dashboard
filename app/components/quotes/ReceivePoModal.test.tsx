// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { useFetcher } from "@remix-run/react";
import { act, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { deferred, renderInApp, type Submission } from "~/test/components-harness";
import ReceivePoModal, { type ReceivePoActionData } from "./ReceivePoModal";

function setup(respond?: (s: Submission) => unknown) {
  function Page() {
    const fetcher = useFetcher<ReceivePoActionData>();
    const [open, setOpen] = useState(true);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open</button>
        <ReceivePoModal isOpen={open} onClose={() => setOpen(false)} fetcher={fetcher} />
      </>
    );
  }
  const app = renderInApp(<Page />, { respond });
  return {
    ...app,
    fill: async () => {
      await app.user.type(screen.getByLabelText("PO Number"), " PO-77 ");
      await app.user.upload(screen.getByLabelText("Customer PO file"), new File(["%PDF"], "po.pdf", { type: "application/pdf" }));
    },
    submit: () => app.user.click(screen.getByRole("button", { name: "Receive PO & Create Order" })),
  };
}

describe("ReceivePoModal", () => {
  it("sends the trimmed PO number with the file", async () => {
    const page = setup();
    await page.fill();
    expect(screen.getByText("Selected: po.pdf")).toBeVisible();
    await page.submit();
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields).toEqual({ intent: "receivePo", poNumber: "PO-77", file: "po.pdf" });
  });

  it("asks for the number first, then for the file", async () => {
    const page = setup();
    await page.user.type(screen.getByLabelText("PO Number"), "   ");
    await page.submit();
    expect(screen.getByText("PO number is required.")).toBeVisible();
    await page.user.type(screen.getByLabelText("PO Number"), "PO-1{Enter}");
    expect(screen.getByText("Customer PO file is required.")).toBeVisible();
    expect(page.submissions).toHaveLength(0);
  });

  it("creates one order for a double click", async () => {
    const answer = deferred<unknown>();
    const page = setup(() => answer.promise);
    await page.fill();
    await page.user.dblClick(screen.getByRole("button", { name: "Receive PO & Create Order" }));
    expect(screen.getByRole("button", { name: "Receiving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await act(async () => answer.resolve({}));
    expect(page.submissions).toHaveLength(1);
  });

  it("shows the server's reasons and keeps the entry", async () => {
    const page = setup(() => ({ validationErrors: ["Quote has no lines.", "Quote expired."] }));
    await page.fill();
    await page.submit();
    expect(await screen.findByText("Quote has no lines. Quote expired.")).toBeVisible();
    expect(screen.getByLabelText("PO Number")).toHaveValue(" PO-77 ");
  });

  it("starts empty when opened again", async () => {
    const page = setup();
    await page.fill();
    await page.user.click(screen.getByRole("button", { name: "Cancel" }));
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByLabelText("PO Number")).toHaveValue("");
    expect(screen.queryByText("Selected: po.pdf")).not.toBeInTheDocument();
  });

  it.fails("BUG: the error of the last attempt is still shown when opened again", async () => {
    const page = setup(() => ({ error: "Quote expired" }));
    await page.fill();
    await page.submit();
    await screen.findByText("Quote expired");
    await page.user.click(screen.getByRole("button", { name: "Cancel" }));
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.queryByText("Quote expired")).not.toBeInTheDocument();
  });
});
