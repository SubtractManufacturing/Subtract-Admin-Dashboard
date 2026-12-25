// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderInApp, type Submission } from "~/test/components-harness";
import { AttachmentsSection } from "./AttachmentsSection";

vi.mock("./FileViewerModal", () => ({
  default: ({ isOpen, fileName, fileUrl, onDelete }: { isOpen: boolean; fileName: string; fileUrl: string; onDelete?: () => void }) =>
    isOpen ? (
      <div role="dialog" aria-label={`Viewing ${fileName}`}>
        {fileUrl}
        {onDelete && <button onClick={onDelete}>Delete viewed file</button>}
      </div>
    ) : null,
}));

const attachments = [
  { id: "a1", fileName: "drawing.pdf", contentType: "application/pdf", fileSize: 2048, createdAt: "2026-03-05T12:00:00Z" },
  { id: "a2", fileName: "archive.zip", contentType: "application/zip", fileSize: 10 },
  { id: "a3", fileName: "customer-po.pdf", contentType: "application/pdf", isProtected: true },
];

let confirm: ReturnType<typeof vi.fn<() => boolean>>;
let fetched: string[];
beforeEach(() => {
  confirm = vi.fn(() => true);
  fetched = [];
  vi.stubGlobal("confirm", confirm);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    fetched.push(url);
    return new Response("x");
  }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(props: Partial<ComponentProps<typeof AttachmentsSection>> = {}, respond?: (s: Submission) => unknown) {
  const app = renderInApp(<AttachmentsSection attachments={attachments} entityType="order" entityId={5} {...props} />, { respond });
  const file = (name: string) => {
    // The innermost row that holds both the name and its buttons.
    let node = screen.getByText(name).parentElement!;
    while (!node.querySelector("button")) node = node.parentElement!;
    return within(node);
  };
  const choose = (name: string) =>
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(["x"], name)] } });
  return { ...app, file, choose };
}

describe("AttachmentsSection", () => {
  it("uploads to the right record and reloads the page once", async () => {
    const page = setup({}, () => ({ success: true, attachmentId: "new" }));
    page.choose("photo.png");
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields).toEqual({
      file: "photo.png", intent: "uploadAttachment", _noRedirect: "1", entityType: "order", entityId: "5",
    });
    await waitFor(() => expect(page.revalidations()).toBeGreaterThan(1));
    expect(await page.keepsReloading()).toBe(false);
  });

  it("asks before deleting", async () => {
    const page = setup();
    confirm.mockReturnValue(false);
    await page.user.click(page.file("archive.zip").getByRole("button", { name: "Delete" }));
    expect(page.submissions).toHaveLength(0);
    confirm.mockReturnValue(true);
    await page.user.click(page.file("archive.zip").getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields).toEqual({ intent: "deleteAttachment", attachmentId: "a2" });
  });

  it("lets the page delete in its own way", async () => {
    const onDeleteOverride = vi.fn();
    const page = setup({ onDeleteOverride });
    await page.user.click(page.file("archive.zip").getByRole("button", { name: "Delete" }));
    expect(onDeleteOverride).toHaveBeenCalledWith("a2");
    expect(page.submissions).toHaveLength(0);
  });

  it("protects certain files, in the list and in the viewer", async () => {
    const page = setup();
    expect(page.file("customer-po.pdf").queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    await page.user.click(screen.getByText("customer-po.pdf").closest<HTMLElement>('[role="button"]')!);
    expect(screen.getByRole("dialog", { name: "Viewing customer-po.pdf" })).toHaveTextContent("/download/attachment/a3?inline");
    expect(screen.queryByRole("button", { name: "Delete viewed file" })).not.toBeInTheDocument();
  });

  it("lets those with the right delete protected files", () => {
    const page = setup({ canDeleteProtected: true });
    expect(page.file("customer-po.pdf").getByRole("button", { name: "Delete" })).toBeVisible();
  });

  it("offers neither upload nor delete when read-only", () => {
    setup({ readOnly: true });
    expect(screen.queryByRole("button", { name: "Upload File" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Download" })).toHaveLength(3);
  });

  it("downloads without opening the viewer", async () => {
    const page = setup();
    await page.user.click(page.file("drawing.pdf").getByRole("button", { name: "Download" }));
    expect(fetched).toEqual(["/download/attachment/a1"]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.fails("BUG: Enter on a file's Download button opens the viewer instead", async () => {
    const page = setup();
    page.file("drawing.pdf").getByRole("button", { name: "Download" }).focus();
    await page.user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(fetched).toEqual(["/download/attachment/a1"]);
  });

  it.fails("BUG: a failed upload shows no error", async () => {
    const page = setup({}, () => ({ error: "File is larger than 10MB" }));
    page.choose("huge.step");
    expect(await screen.findByText("File is larger than 10MB")).toBeVisible();
  });
});
