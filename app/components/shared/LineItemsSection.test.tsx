// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderInApp } from "~/test/components-harness";
import { LineItemsSection } from "./LineItemsSection";

type Props = ComponentProps<typeof LineItemsSection>;

const drawing = (id: string, fileName: string) => ({
  id, fileName, contentType: "application/pdf", fileSize: 1, signedUrl: `/f/${id}`, thumbnailSignedUrl: null,
});
const items: Props["items"] = [
  {
    id: 1,
    name: "Bracket",
    description: "Rush",
    quantity: 3,
    unitPrice: "33.33",
    totalPrice: "100.00",
    part: { id: "p1", partName: "bracket.step", tolerance: "±0.01", drawings: [drawing("d1", "front.pdf"), drawing("d2", "side.pdf")], conversionStatus: "failed" },
  },
  { id: 2, name: "Setup fee", quantity: 1, unitPrice: "50", totalPrice: "50" },
];

function setup(props: Partial<Props> = {}) {
  const calls = {
    onAdd: vi.fn(),
    onDelete: vi.fn(),
    onSaveField: vi.fn(),
    onSaveAttribute: vi.fn(),
    onDrawingUpload: vi.fn(),
    onDrawingDelete: vi.fn(),
    onView3DModel: vi.fn(),
    onViewDrawing: vi.fn(),
    onRestoreArchived: vi.fn(),
  };
  const app = renderInApp(<LineItemsSection items={items} entityType="quote" subtotal="$150.00" {...calls} {...props} />);
  const row = (name: string) => within(screen.getByRole("button", { name }).closest("tr")!);
  const click = (name: string | RegExp) => app.user.click(screen.getByRole("button", { name }));
  return { ...calls, user: app.user, row, click };
}

describe("LineItemsSection", () => {
  it("shows a quote's stored line total, not quantity times unit price", () => {
    const quote = setup();
    expect(quote.row("Bracket").getByRole("button", { name: "$100.00" })).toBeVisible();
    expect(screen.getByRole("cell", { name: "$150.00" })).toBeVisible();
  });

  it("shows an order's exact line total, which cannot be edited", async () => {
    const order = setup({ entityType: "order" });
    await order.click("$100.00");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
  });

  it.each([
    ["name", "Setup fee", "Setup fee", "Tooling"],
    ["unitPrice", "$50.00", "50", "10%"],
    ["quantity", "1", "1", "4"],
  ])("saves %s once with Enter", async (field, button, before, after) => {
    const page = setup({ items: [{ ...items[1], totalPrice: "75" }] });
    await page.click(button);
    const input = screen.queryByRole("spinbutton") ?? screen.getByRole("textbox");
    expect((input as HTMLInputElement).value).toBe(before);
    await page.user.clear(input);
    await page.user.type(input, `${after}{Enter}`);
    expect(page.onSaveField).toHaveBeenCalledExactlyOnceWith(2, field, after);
    expect(input).not.toBeInTheDocument();
  });

  it("saves the total of a quote line", async () => {
    const page = setup();
    await page.click("$100.00");
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "120.50" } });
    await page.user.type(screen.getByRole("spinbutton"), "{Enter}");
    expect(page.onSaveField).toHaveBeenCalledExactlyOnceWith(1, "totalPrice", "120.50");
  });

  it("keeps line breaks in a description and drops the edit on Escape", async () => {
    const page = setup();
    await page.click("Rush");
    await page.user.type(screen.getByPlaceholderText("Description"), "{Shift>}{Enter}{/Shift}today{Enter}");
    expect(page.onSaveField).toHaveBeenCalledExactlyOnceWith(1, "description", "Rush\ntoday");
    await page.click("Rush");
    await page.user.type(screen.getByPlaceholderText("Description"), " again{Escape}");
    expect(page.onSaveField).toHaveBeenCalledOnce();
    await page.click("Rush");
    expect(screen.getByPlaceholderText("Description")).toHaveValue("Rush");
  });

  it("names the right line when deleting", async () => {
    const page = setup();
    await page.user.click(page.row("Setup fee").getByRole("button", { name: "Delete line item" }));
    expect(page.onDelete).toHaveBeenLastCalledWith(2, undefined);
    await page.user.click(page.row("Bracket").getByRole("button", { name: "Delete line item" }));
    expect(page.onDelete).toHaveBeenLastCalledWith(1, "p1");
  });

  it("changes nothing on a read-only quote", async () => {
    const page = setup({ readOnly: true });
    for (const name of ["Bracket", "Rush", "3", "$33.33", "$100.00"]) await page.click(name);
    await page.click("Specs");
    await page.click("±0.01");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Delete|Add Line Item|Upload/ })).not.toBeInTheDocument();
  });

  it("edits the part's specs, with ± for a numeric tolerance", async () => {
    const page = setup();
    await page.click("Specs");
    await page.click("±0.01");
    const tolerance = screen.getByPlaceholderText("e.g., ±0.005");
    await page.user.clear(tolerance);
    await page.user.type(tolerance, "0.002{Enter}");
    expect(page.onSaveAttribute).toHaveBeenCalledExactlyOnceWith("p1", "tolerance", "±0.002");
  });

  it("saves an emptied tolerance as empty, not as a bare ±", async () => {
    const page = setup();
    await page.click("Specs");
    await page.click("±0.01");
    const tolerance = screen.getByPlaceholderText("e.g., ±0.005");
    await page.user.clear(tolerance);
    await page.user.type(tolerance, "{Enter}");
    expect(page.onSaveAttribute).toHaveBeenCalledExactlyOnceWith("p1", "tolerance", "");
  });

  it("uploads drawings to the part that has none yet", () => {
    const page = setup({ items: [{ ...items[0], part: { ...items[0].part!, drawings: [] } }] });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [new File(["x"], "top.pdf")] } });
    expect(page.onDrawingUpload).toHaveBeenCalledExactlyOnceWith("p1", expect.anything());
  });

  it("says when there are no lines", () => {
    setup({ items: [] });
    expect(screen.getByText("No line items added yet.")).toBeVisible();
  });
});

describe("LineItemsSection drawings", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks before deleting a drawing", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const page = setup();
    await page.click("Specs");
    await page.click("Delete side.pdf");
    expect(confirm).toHaveBeenCalledWith('Delete "side.pdf"?');
    expect(page.onDrawingDelete).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await page.click("Delete side.pdf");
    expect(page.onDrawingDelete).toHaveBeenCalledExactlyOnceWith("d2", "p1");
    expect(page.onViewDrawing).not.toHaveBeenCalled();
  });
});

describe("archived line items", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-05T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  const archived = (id: number, name: string, hardDeleteAt: string) => ({
    id, name, quantity: 2, archivedAt: "2026-03-01T12:00:00Z", hardDeleteAt,
  });

  it("shows when each expires and restores the chosen one", async () => {
    const page = setup({
      archivedItems: [archived(8, "Old plate", "2026-03-07T12:00:00Z"), archived(9, "Old pin", "2026-03-05T13:00:00Z")],
    });
    await page.click("Archived 2");
    const row = within(screen.getByRole("row", { name: /Old pin/ }));
    expect(row.getByText("Expires in 1 hour")).toBeVisible();
    expect(screen.getByText("Expires in 2 days")).toBeVisible();
    await page.user.click(row.getByRole("button", { name: "Restore" }));
    expect(page.onRestoreArchived).toHaveBeenCalledExactlyOnceWith(9);
  });

  it("lists them without Restore while the line items are locked", async () => {
    const page = setup({ archivedItems: [archived(8, "Old plate", "2026-03-07T12:00:00Z")], readOnly: true });
    await page.click("Archived 1");
    expect(screen.getByRole("cell", { name: "Old plate" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Restore" })).not.toBeInTheDocument();
  });

  it("restores one at a time", async () => {
    const page = setup({
      archivedItems: [archived(8, "Old plate", "2026-03-07T12:00:00Z"), archived(9, "Old pin", "2026-03-07T12:00:00Z")],
      isRestoringArchived: true,
      restoringArchivedLineItemId: 9,
    });
    await page.click("Archived 2");
    expect(screen.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Restore" })).toBeDisabled();
  });
});
