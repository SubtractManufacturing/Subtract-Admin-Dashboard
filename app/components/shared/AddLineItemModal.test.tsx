// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { redirect } from "@remix-run/node";
import { useFetcher } from "@remix-run/react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import type { Part } from "~/lib/db/schema";
import { deferred, fieldUnder, renderInApp } from "~/test/components-harness";
import { AddLineItemModal } from "./AddLineItemModal";

type Props = ComponentProps<typeof AddLineItemModal>;

const bracket = {
  id: "part-1",
  partName: "Bracket",
  material: "6061",
  tolerance: "±0.005",
  finishing: null,
  notes: "Deburr edges",
} as Part;

function setup({ prefillFromLineItem = null, ...props }: Partial<Props> = {}, respond?: () => unknown) {
  const submitted: Record<string, FormDataEntryValue>[] = [];
  const onSubmit = vi.fn((form: FormData) => {
    submitted.push(Object.fromEntries(form));
  });
  let rerenderPage = () => {};
  function Page() {
    const fetcher = useFetcher();
    const [open, setOpen] = useState(true);
    const [, refresh] = useState(0);
    rerenderPage = () => refresh((n) => n + 1);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open</button>
        <AddLineItemModal
          context="quote"
          fetcher={fetcher}
          onSubmit={(form) => {
            onSubmit(form);
            fetcher.submit(form, { method: "post", encType: "multipart/form-data" });
          }}
          // The quote and order pages build this object inline on every render.
          {...props}
          prefillFromLineItem={prefillFromLineItem && { ...prefillFromLineItem }}
          isOpen={open}
          onClose={() => setOpen(false)}
        />
      </>
    );
  }
  const app = renderInApp(<Page />, { respond });
  const upload = (name: string) =>
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File(["x"], name)] },
    });
  const press = () => app.user.click(screen.getByRole("button", { name: /^(Add Line Item|Attach part)$/ }));
  /** Submits and waits until the line is saved. */
  const submit = async () => {
    await press();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  };
  /** Skips the browser's own field checks, which happy-dom gets wrong for step="0.01". */
  const submitUnchecked = () => fireEvent.submit(screen.getByRole("dialog").querySelector("form")!);
  return { ...app, submitted, onSubmit, upload, press, submit, submitUnchecked, rerenderPage: () => act(() => rerenderPage()) };
}

const unit = () => fieldUnder("Unit Price ($)");
const total = () => fieldUnder("Total Price ($)");
const quantity = () => fieldUnder("Quantity");

describe("AddLineItemModal pricing", () => {
  it("submits unit and total price of a quote line and closes", async () => {
    const page = setup();
    await page.user.type(fieldUnder("Item Name"), "  Setup fee ");
    await page.user.clear(quantity());
    await page.user.type(quantity(), "3");
    await page.user.type(unit(), "12.50");
    expect(total()).toHaveValue("37.50");
    await page.submit();
    expect(page.submitted).toEqual([
      { name: "Setup fee", description: "", notes: "", quantity: "3", unitPrice: "12.50", totalPrice: "37.50" },
    ]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("follows the quantity when it changes after the price", async () => {
    const page = setup();
    await page.user.type(unit(), "10");
    await page.user.clear(quantity());
    await page.user.type(quantity(), "4");
    expect(total()).toHaveValue("40.00");
    await page.user.clear(unit());
    expect(total()).toHaveValue("");
  });

  it("derives the unit price from a pasted total", async () => {
    const page = setup();
    await page.user.type(fieldUnder("Item Name"), "Fee");
    await page.user.clear(quantity());
    await page.user.type(quantity(), "4");
    await page.user.click(total());
    await page.user.paste("250");
    expect(unit()).toHaveValue("62.50");
    await page.submit();
    expect(page.submitted[0]).toMatchObject({ unitPrice: "62.50", totalPrice: "250.00" });
  });

  it("leaves the unit price alone while the quantity is zero or the total is not a number", async () => {
    const page = setup();
    await page.user.type(unit(), "7");
    await page.user.click(total());
    await page.user.clear(total());
    expect(unit()).toHaveValue("7");
    await page.user.paste("abc");
    expect(unit()).toHaveValue("7");
    expect(total()).toHaveValue("abc");
    fireEvent.change(quantity(), { target: { value: "0" } });
    await page.user.clear(total());
    await page.user.paste("50");
    expect(unit()).toHaveValue("7");
  });

  it("submits a typed total of 250 as 250", async () => {
    const page = setup();
    await page.user.type(fieldUnder("Item Name"), "Fee");
    await page.user.type(total(), "250");
    await page.submit();
    expect(page.submitted[0]).toMatchObject({ unitPrice: "250.00", totalPrice: "250.00" });
  });

  it("keeps a total that does not divide evenly (3 for 100.00)", async () => {
    const page = setup();
    await page.user.type(fieldUnder("Item Name"), "Fee");
    await page.user.clear(quantity());
    await page.user.type(quantity(), "3");
    await page.user.click(total());
    await page.user.paste("100");
    await page.submit();
    expect(page.submitted[0]).toMatchObject({ totalPrice: "100.00" });
  });

  it("turns a percentage into a discount on the other lines' subtotal", async () => {
    const page = setup({ positiveSubtotalForDiscount: 500 });
    await page.user.type(fieldUnder("Item Name"), "Loyalty discount");
    await page.user.type(unit(), "10%");
    await page.submit();
    expect(page.submitted[0]).toMatchObject({ unitPrice: "-50.00", totalPrice: "-50.00" });
  });

  it("previews a 10% discount on 500 as -50.00", async () => {
    const page = setup({ positiveSubtotalForDiscount: 500 });
    await page.user.type(unit(), "10%");
    expect(total()).toHaveValue("-50.00");
  });

  it("keeps a typed total when the quantity changes, and forgets the unit price when it is cleared", async () => {
    const page = setup();
    await page.user.type(total(), "100");
    fireEvent.change(quantity(), { target: { value: "8" } });
    expect(total()).toHaveValue("100");
    expect(unit()).toHaveValue("12.50");
    await page.user.type(total(), "{Backspace}{Backspace}{Backspace}");
    expect(unit()).toHaveValue("");
  });

  it("refuses a total that is not a number next to the total", async () => {
    const page = setup();
    await page.user.type(fieldUnder("Item Name"), "Fee");
    await page.user.type(total(), "abc");
    await page.press();
    expect(await screen.findByText("Invalid total")).toBeVisible();
    expect(page.onSubmit).not.toHaveBeenCalled();
  });

  it("sends the exact total of an order line, which shows no total field", async () => {
    const page = setup({ context: "order" });
    await page.user.type(fieldUnder("Item Name"), "Freight");
    await page.user.type(unit(), "80");
    await page.submit();
    expect(screen.queryByText("Total Price ($)")).not.toBeInTheDocument();
    expect(page.submitted[0]).toMatchObject({ unitPrice: "80.00", quantity: "1", totalPrice: "80.00" });
  });

  it.each([
    ["no name", "", "1", "5", "Name is required"],
    ["zero quantity", "Fee", "0", "5", "Enter a valid quantity (at least 1)"],
    ["price that is not a number", "Fee", "1", "abc", "Invalid price"],
    ["percentage without priced lines", "Fee", "1", "10%", "Add priced line items before applying a percentage discount"],
  ])("refuses %s and stays open", async (_case, name, qty, price, message) => {
    const page = setup();
    if (name) await page.user.type(fieldUnder("Item Name"), name);
    fireEvent.change(quantity(), { target: { value: qty } });
    await page.user.type(unit(), price);
    page.submitUnchecked();
    expect(await screen.findByText(message)).toBeVisible();
    expect(page.onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

describe("AddLineItemModal parts", () => {
  it("names the line after an uploaded file and sends its specs and drawings", async () => {
    const page = setup({ context: "order" });
    page.upload("housing.v2.step");
    expect(await screen.findByText("housing.v2.step")).toBeVisible();
    expect(fieldUnder("Item Name")).toHaveValue("housing.v2");
    await page.user.type(fieldUnder("Material"), "6061");
    await page.user.type(fieldUnder("Tolerance"), "0.01");
    await page.user.type(fieldUnder("Finish"), "Anodized");
    const drawings = document.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
    fireEvent.change(drawings, { target: { files: [new File(["a"], "a.pdf"), new File(["b"], "b.pdf")] } });
    await page.user.click(screen.getAllByRole("button", { name: "Remove" }).at(-2)!);
    await page.submit();

    const [line] = page.submitted;
    expect(line).toMatchObject({ name: "housing.v2", material: "6061", tolerance: "±0.01", finish: "Anodized", drawingCount: "1" });
    expect((line.file as File).name).toBe("housing.v2.step");
    expect((line.drawing_0 as File).name).toBe("b.pdf");
  });

  it("links a library part instead of a file and keeps a name already typed", async () => {
    const page = setup({ existingParts: [bracket] });
    await page.user.type(fieldUnder("Item Name"), "Left bracket");
    await page.user.click(screen.getByRole("button", { name: "or select from part library" }));
    await page.user.click(screen.getByRole("button", { name: /Bracket Material: 6061/ }));
    expect(screen.getByText("From part library")).toBeVisible();
    await page.submit();
    expect(page.submitted[0]).toMatchObject({
      name: "Left bracket",
      partId: "part-1",
      description: "Material: 6061\nTolerance: ±0.005\nDeburr edges",
    });
    expect(page.submitted[0]).not.toHaveProperty("file");
  });

  it("names the line after the library part when nothing was typed, and keeps a typed description", async () => {
    const page = setup({ existingParts: [{ ...bracket, id: "part-0", partName: "Plate" } as Part, bracket] });
    await page.user.click(screen.getByRole("button", { name: "More details" }));
    await page.user.type(fieldUnder("Description"), "Customer wording");
    await page.user.click(screen.getByRole("button", { name: "or select from part library" }));
    await page.user.click(screen.getByRole("button", { name: /Bracket Material: 6061/ }));
    expect(screen.getByText("Bracket")).toBeVisible();
    await page.submit();
    expect(page.submitted[0]).toMatchObject({ name: "Bracket", partId: "part-1", description: "Customer wording" });
  });

  it("takes a dropped file, and only highlights the drop zone while a file is over it", async () => {
    const page = setup();
    const zone = screen.getByRole("button", { name: /Upload your part file/ });
    const idle = zone.className;
    fireEvent.dragEnter(zone);
    expect(zone.className).not.toBe(idle);
    fireEvent.dragLeave(zone);
    expect(zone.className).toBe(idle);
    // Not cancelling dragover makes the browser refuse the drop; not cancelling drop makes it open the file.
    expect(fireEvent.dragOver(zone)).toBe(false);
    expect(zone.className).not.toBe(idle);
    expect(fireEvent.drop(zone, { dataTransfer: { files: [] } })).toBe(false);
    expect(zone.className).toBe(idle);
    fireEvent.drop(zone, { dataTransfer: { files: [new File(["x"], "dropped.step")] } });
    expect(await screen.findByText("dropped.step")).toBeVisible();
    await page.submit();
    expect((page.submitted[0].file as File).name).toBe("dropped.step");
  });

  it("does not submit a part that was removed again", async () => {
    const page = setup({ existingParts: [bracket] });
    page.upload("housing.step");
    await page.user.click(await screen.findByRole("button", { name: "Remove" }));
    await page.submit();
    expect(page.submitted[0]).not.toHaveProperty("file");
    expect(page.submitted[0]).not.toHaveProperty("partId");
  });

  it.each(["-5", "10%"])("refuses a price of %s once a part is attached", async (price) => {
    const page = setup({ positiveSubtotalForDiscount: 500 });
    await page.user.type(unit(), price);
    page.upload("housing.step");
    page.submitUnchecked();
    expect(await screen.findByText(/part-linked line items/i)).toBeVisible();
    expect(page.onSubmit).not.toHaveBeenCalled();
  });

  it("starts empty when opened again", async () => {
    const page = setup();
    page.upload("housing.step");
    await page.user.type(unit(), "5");
    await page.user.click(screen.getByRole("button", { name: "Cancel" }));
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    expect(fieldUnder("Item Name")).toHaveValue("");
    expect(unit()).toHaveValue("");
    expect(total()).toHaveValue("");
    expect(screen.queryByText("housing.step")).not.toBeInTheDocument();
  });

  it("carries nothing over from the previous line: details, quantity, part or specs", async () => {
    const page = setup({ existingParts: [bracket] });
    page.upload("housing.step");
    await page.user.type(fieldUnder("Material"), "6061");
    await page.user.type(fieldUnder("Finish"), "Anodized");
    await page.user.clear(quantity());
    await page.user.type(quantity(), "8");
    await page.user.click(screen.getByRole("button", { name: "More details" }));
    await page.user.type(fieldUnder("Description"), "Old description");
    await page.user.type(fieldUnder("Notes"), "Old notes");
    await page.submit();
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("button", { name: "More details" })).toBeInTheDocument();
    page.upload("second.step");
    await screen.findByText("second.step");
    await page.submit();
    expect(page.submitted[1]).toMatchObject({
      name: "second", quantity: "1", description: "", notes: "", material: "", tolerance: "", finish: "",
    });

    await page.user.click(screen.getByRole("button", { name: "Open" }));
    await page.user.click(screen.getByRole("button", { name: "or select from part library" }));
    await page.user.click(screen.getByRole("button", { name: /Bracket Material: 6061/ }));
    await page.submit();
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    await page.user.type(fieldUnder("Item Name"), "Freight");
    await page.submit();
    expect(page.submitted[3]).toMatchObject({ name: "Freight", description: "" });
    expect(page.submitted[3]).not.toHaveProperty("partId");
  });
});

describe("AddLineItemModal saving", () => {
  it("keeps everything typed and says why when the line was refused, then saves it", async () => {
    let answer: unknown = { error: "This quote is sent, so its prices are locked." };
    const page = setup({}, () => answer);
    page.upload("housing.step");
    await page.user.type(fieldUnder("Material"), "6061");
    fireEvent.change(unit(), { target: { value: "12" } });
    page.submitUnchecked();

    expect(await screen.findByRole("alert")).toHaveTextContent("This quote is sent, so its prices are locked.");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("housing.step")).toBeVisible();
    expect(fieldUnder("Item Name")).toHaveValue("housing");
    expect(fieldUnder("Material")).toHaveValue("6061");
    expect(total()).toHaveValue("12.00");

    // The quote page answers a saved line with a redirect to itself.
    answer = redirect("/");
    page.submitUnchecked();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(page.submitted[1]).toMatchObject({ name: "housing", material: "6061", unitPrice: "12.00" });

    await page.user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fieldUnder("Item Name")).toHaveValue("");
    expect(screen.queryByText("housing.step")).not.toBeInTheDocument();
  });

  it("saves once however often it is submitted, and stays open until the answer", async () => {
    const answer = deferred<unknown>();
    const page = setup({}, () => answer.promise);
    await page.user.type(fieldUnder("Item Name"), "Freight");
    await page.user.type(unit(), "5");
    act(() => {
      page.submitUnchecked();
      page.submitUnchecked();
    });
    expect(await screen.findByRole("button", { name: "Saving..." })).toBeDisabled();
    page.submitUnchecked();
    await page.user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(page.onSubmit).toHaveBeenCalledTimes(1);

    answer.resolve({ lineItem: { id: 1 } });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("AddLineItemModal promoting a line to a part", () => {
  const promote = {
    promoteLineItemId: 9,
    initialLineItemName: "Bracket",
    prefillFromLineItem: { quantity: 2, unitPrice: "15.00", totalPrice: "30.00", description: "Rush", notes: "n" },
  };

  it("keeps the price and quantity of the line it came from", async () => {
    const page = setup(promote);
    expect(screen.getByRole("dialog", { name: "Promote to part line item" })).toBeInTheDocument();
    page.upload("bracket.step");
    await screen.findByText("bracket.step");
    page.submitUnchecked();
    expect(page.submitted[0]).toMatchObject({
      lineItemId: "9",
      name: "Bracket",
      quantity: "2",
      unitPrice: "15.00",
      totalPrice: "30.00",
      description: "Rush",
      notes: "n",
    });
  });

  it("keeps a stored total that does not divide evenly until the quantity changes", async () => {
    const page = setup({
      ...promote,
      prefillFromLineItem: { quantity: 3, unitPrice: "33.33", totalPrice: "100.00" },
    });
    expect(total()).toHaveValue("100.00");
    await page.submit();
    expect(page.submitted[0]).toMatchObject({ unitPrice: "33.33", totalPrice: "100.00" });
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.change(quantity(), { target: { value: "6" } });
    expect(total()).toHaveValue("199.98");
  });

  it("keeps the chosen file and edits through a page refresh while promoting", async () => {
    const page = setup(promote);
    page.upload("bracket.step");
    await screen.findByText("bracket.step");
    page.rerenderPage();
    expect(screen.getByText("bracket.step")).toBeVisible();
  });
});
