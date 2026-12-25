// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PART_ASSET_ADMIN_INTENT } from "~/lib/part-asset-admin.shared";
import { renderInApp, type Submission } from "~/test/components-harness";
import { PartAssetAdminTrigger, type PartAssetAdminContext } from "./PartAssetAdminFlyout";

const cad: PartAssetAdminContext = {
  surface: "cad3d", entity: "part", id: "p1", partName: "Bracket", conversionStatus: "failed", meshConversionError: "Bad solid", cadFileUrl: "/files/bracket.sldprt?sig=1",
};
const drawing: PartAssetAdminContext = { surface: "drawing", entity: "quote_part", parentPartId: "qp1", drawingId: "d1", fileName: "front.pdf" };

const confirm = vi.fn(() => true);
let versions: () => Response;
let fetched: string[];
beforeEach(() => {
  fetched = [];
  versions = () => Response.json({ versions: [
    { id: "v2", version: 2, isCurrentVersion: true, fileName: "b2.step", fileSize: 1 },
    { id: "v1", version: 1, isCurrentVersion: false, fileName: "b1.step", fileSize: 1 },
  ] });
  vi.stubGlobal("confirm", confirm.mockReset().mockReturnValue(true));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { fetched.push(url); return versions(); }));
});
afterEach(() => vi.unstubAllGlobals());

function setup(context: PartAssetAdminContext, { allowed = true, respond }: { allowed?: boolean; respond?: (s: Submission) => unknown } = {}) {
  const onThumbnail = vi.fn();
  const app = renderInApp(
    <PartAssetAdminTrigger action="/orders/O-105" context={context}>
      <button onClick={onThumbnail}>Thumbnail</button>
    </PartAssetAdminTrigger>,
    { pageData: { canUsePartAssetAdmin: allowed }, respond },
  );
  fireEvent.mouseDown(screen.getByRole("button", { name: "Thumbnail" }), { ctrlKey: true, shiftKey: true, button: 0 });
  return { ...app, onThumbnail, click: (name: string) => app.user.click(screen.getByRole("button", { name })) };
}
const sent = (submissions: Submission[]) => submissions.map(({ path, fields }) => ({ path, ...fields }));

describe("PartAssetAdminTrigger", () => {
  it("is just the thumbnail for everybody else", async () => {
    const page = setup(cad, { allowed: false });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await page.click("Thumbnail");
    expect(page.onThumbnail).toHaveBeenCalledOnce();
  });

  it("opens only with Ctrl+Shift, and leaves a normal click alone", async () => {
    const page = setup(cad);
    await page.click("Close");
    await page.click("Thumbnail");
    expect(page.onThumbnail).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Thumbnail" }), { ctrlKey: true, shiftKey: true });
    expect(screen.getByRole("dialog", { name: "Part asset admin" })).toBeInTheDocument();
  });

  it("shows why conversion failed", async () => {
    setup(cad);
    expect(screen.getByText("Bad solid")).toBeVisible();
    expect(screen.getByText(/sldprt` may not be supported/)).toBeVisible();
    expect(await screen.findByText(/v2 \(current\) — b2\.step/)).toBeVisible();
    expect(fetched).toEqual(["/parts/p1/versions"]);
  });

  it("regenerates without asking, but asks before clearing", async () => {
    const page = setup({ ...cad, entity: "quote_part" });
    await page.click("Regenerate mesh");
    await waitFor(() => expect(sent(page.submissions)).toEqual([{ path: "/orders/O-105", intent: PART_ASSET_ADMIN_INTENT, operation: "regenerateMesh", quotePartId: "p1" }]));
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockReturnValue(false);
    await waitFor(() => expect(screen.getByRole("button", { name: "Clear mesh & thumbnail" })).toBeEnabled());
    await page.click("Clear mesh & thumbnail");
    expect(confirm).toHaveBeenCalledOnce();
    expect(page.submissions).toHaveLength(1);
  });

  it("deletes an old CAD version after asking; the current one cannot be deleted", async () => {
    const page = setup(cad);
    await screen.findByText(/v1 — b1\.step/);
    expect(screen.getAllByRole("button", { name: "Delete" })).toHaveLength(1);
    await page.click("Delete");
    expect(confirm).toHaveBeenCalledWith("Delete CAD version v1?");
    await waitFor(() => expect(sent(page.submissions)).toEqual([{ path: "/orders/O-105", intent: PART_ASSET_ADMIN_INTENT, operation: "deleteCadVersion", versionId: "v1" }]));
  });

  it("deletes a drawing of the right part after asking", async () => {
    const page = setup(drawing);
    confirm.mockReturnValue(false);
    await page.click("Delete drawing");
    expect(page.submissions).toHaveLength(0);
    confirm.mockReturnValue(true);
    await page.click("Delete drawing");
    await waitFor(() => expect(sent(page.submissions)).toEqual([{ path: "/orders/O-105", intent: PART_ASSET_ADMIN_INTENT, operation: "deleteTechnicalDrawing", drawingId: "d1", quotePartId: "qp1" }]));
  });

  it("shows failures of the action and of the version list", async () => {
    versions = () => new Response("", { status: 500 });
    const page = setup(cad, { respond: () => ({ error: "No CAD file" }) });
    expect(await screen.findByText("Could not load CAD versions")).toBeVisible();
    await page.click("Regenerate mesh");
    expect(await screen.findByText("No CAD file")).toBeVisible();
  });

  it.fails("BUG: after one successful action the page reloads its data without end", async () => {
    const page = setup(drawing);
    await page.click("Delete drawing");
    await waitFor(() => expect(page.revalidations()).toBeGreaterThan(1));
    expect(await page.keepsReloading()).toBe(false);
  });
});
