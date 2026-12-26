// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import type { QuoteLineItem, QuotePart, QuotePriceCalculation } from "~/lib/db/schema";
import QuotePriceCalculatorModal from "./QuotePriceCalculatorModal";

type Props = ComponentProps<typeof QuotePriceCalculatorModal>;

const part = (id: string, partName: string, tolerance: string | null = null) =>
  ({ id, partName, tolerance }) as QuotePart;
const lineItem = (id: number, quotePartId: string) => ({ id, quotePartId }) as QuoteLineItem;
const saved = (overrides: Partial<QuotePriceCalculation>) =>
  ({
    quotePartId: "p1",
    quoteLineItemId: 11,
    toolpathGrandTotal: "100.00",
    leadTimeOption: "7-12 Days",
    leadTimeMultiplier: "1.00",
    complexityMultiplier: "2.00",
    toleranceMultiplier: "1.00",
    ...overrides,
  }) as QuotePriceCalculation;

const twoParts = [part("p1", "Bracket"), part("p2", "Housing")];
const twoLines = [lineItem(11, "p1"), lineItem(12, "p2")];

/** Mimics QuoteDetailPage: the modal stays mounted and is opened by a button. */
function Page(props: Partial<Props> & { onSave: Props["onSave"] }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open calculator</button>
      <QuotePriceCalculatorModal
        quoteId={7}
        quoteParts={twoParts}
        quoteLineItems={twoLines}
        {...props}
        isOpen={open}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** The dialog takes focus shortly after opening; type only after that. */
const dialogReady = () => waitFor(() => expect(screen.getByRole("dialog")).toHaveFocus());

async function reopen(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Open calculator" }));
  await dialogReady();
}

async function setup(props: Partial<Props> = {}) {
  const onSave = vi.fn();
  const view = render(<Page onSave={onSave} {...props} />);
  await dialogReady();
  return {
    user: userEvent.setup(),
    onSave,
    update: (next: Partial<Props>) => view.rerender(<Page onSave={onSave} {...props} {...next} />),
  };
}

const toolpath = () => screen.getByLabelText(/Toolpath Grand Total/);
const finalPrice = () => screen.getByText("Final Price").nextElementSibling;
const [COMPLEXITY, TOLERANCE] = [0, 1];
const slide = (index: number, value: string) =>
  fireEvent.change(screen.getAllByRole("slider")[index], { target: { value } });
const threadCount = (label: string) =>
  within(screen.getByText(label).parentElement!.parentElement!).getAllByRole("spinbutton")[0];

describe("QuotePriceCalculatorModal: the price", () => {
  it("shows and saves toolpath plus threads times every multiplier, with tooling added last", async () => {
    const { user, onSave } = await setup({ mode: "singlePart" });

    await user.type(toolpath(), "100");
    await user.type(threadCount("Small (< M3)"), "10"); // 10 x 0.90 = 9.00
    await user.type(threadCount("Medium (M4-M8)"), "4"); // 4 x 0.75 = 3.00
    await user.type(threadCount("Large (> M8)"), "2"); // 2 x 1.10 = 2.20
    await user.click(screen.getByRole("radio", { name: /5-7 Business Days/ })); // x1.5
    slide(COMPLEXITY, "2");
    slide(TOLERANCE, "1.25");
    await user.click(screen.getByRole("checkbox", { name: /Non-Inventory Tooling/ }));
    await user.type(
      within(screen.getByText(/1.5x markup/).parentElement!).getByRole("spinbutton"),
      "40",
    ); // x1.5 = 60.00

    // (100 + 14.20) x 1.5 x 2 x 1.25 = 428.25, plus 60
    expect(finalPrice()).toHaveTextContent("$488.25");
    await user.click(screen.getByRole("button", { name: "Save & Close" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({
      quoteId: 7,
      quotePartId: "p1",
      quoteLineItemId: 11,
      toolpathGrandTotal: 100,
      leadTimeOption: "5-7 Days",
      leadTimeMultiplier: 1.5,
      smallThreadCount: 10,
      smallThreadRate: 0.9,
      mediumThreadCount: 4,
      mediumThreadRate: 0.75,
      largeThreadCount: 2,
      largeThreadRate: 1.1,
      totalThreadCost: 14.2,
      complexityMultiplier: 2,
      toleranceMultiplier: 1.25,
      toolingCost: 40,
      toolingMarkup: 60,
      basePrice: 114.2,
      adjustedPrice: 428.25,
      finalPrice: 488.25,
      notes: "",
    });
  });

  it("drops the tooling cost when tooling is unticked again", async () => {
    const { user, onSave } = await setup({
      mode: "singlePart",
      existingCalculations: [saved({ toolingCost: "40.00" })],
    });
    expect(finalPrice()).toHaveTextContent("$260.00");

    await user.click(screen.getByRole("checkbox", { name: /Non-Inventory Tooling/ }));
    expect(finalPrice()).toHaveTextContent("$200.00");
    await user.click(screen.getByRole("button", { name: "Save & Close" }));

    expect(onSave.mock.calls[0][0]).toMatchObject({
      toolingCost: null,
      toolingMarkup: null,
      finalPrice: 200,
    });
  });

  it("uses edited lead time multipliers and thread rates", async () => {
    const { user, onSave } = await setup({ mode: "singlePart" });
    await user.type(toolpath(), "100");
    await user.type(threadCount("Small (< M3)"), "10");
    slide(COMPLEXITY, "2");

    await user.click(screen.getByRole("button", { name: "Edit Rates" }));
    fireEvent.change(
      within(screen.getByText("Small (< M3)").parentElement!.parentElement!).getAllByRole("spinbutton")[1],
      { target: { value: "2" } },
    );
    await user.click(screen.getByRole("button", { name: "Edit Multipliers" }));
    const standard = screen.getByRole("radio", { name: /7-12 Business Days/ }).closest("label")!;
    fireEvent.change(within(standard).getByRole("spinbutton"), { target: { value: "1.1" } });

    // (100 + 20) x 1.1 x 2
    expect(finalPrice()).toHaveTextContent("$264.00");
    await user.click(screen.getByRole("button", { name: "Save & Close" }));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      leadTimeMultiplier: 1.1,
      smallThreadRate: 2,
      finalPrice: 264,
    });
  });

  it.each([
    ["0.010", "0.75x"],
    ["0.005", "1.00x"],
    ["0.003", "1.20x"],
    ["0.001", "1.50x"],
    [null, "1.00x"],
  ])("starts a part with tolerance %s at a %s tolerance multiplier", async (tolerance, multiplier) => {
    await setup({ quoteParts: [part("p1", "Bracket", tolerance)], mode: "singlePart" });
    expect(screen.getByText(/^Tolerance Multiplier/)).toHaveTextContent(multiplier);
  });

  // The app's own tolerance fields write "±0.005" (see utils/tolerance).
  it("reads a tolerance written as ±0.010 as loose", async () => {
    await setup({ quoteParts: [part("p1", "Bracket", "±0.010")], mode: "singlePart" });
    expect(screen.getByText(/^Tolerance Multiplier/)).toHaveTextContent("0.75x");
  });

  it("starts at the standard multiplier for an unreadable tolerance and says so", async () => {
    await setup({ quoteParts: [part("p1", "Bracket", "ISO 2768-m")], mode: "singlePart" });
    expect(screen.getByText(/^Tolerance Multiplier/)).toHaveTextContent("1.00x");
    expect(screen.getByText(/could not be read as a number/)).toBeVisible();
  });

  it.each(["", "0", "-5"])("refuses to save a toolpath total of %j and says why", async (value) => {
    const { user, onSave } = await setup({ mode: "singlePart" });
    if (value) await user.type(toolpath(), value);
    await user.click(screen.getByRole("button", { name: "Save & Close" }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/valid toolpath grand total greater than \$0.00/)).toBeVisible();
  });

  it("resets every input with Clear", async () => {
    const { user } = await setup({ mode: "singlePart", existingCalculations: [saved({ toolingCost: "40" })] });
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(finalPrice()).toHaveTextContent("$0.00");
    expect(toolpath()).toHaveValue(null);
  });
});

describe("QuotePriceCalculatorModal: one part or all parts", () => {
  it("walks through all parts, saving each against its own line item, then closes", async () => {
    const onPartChange = vi.fn();
    const { user, onSave } = await setup({ onPartChange });
    expect(screen.getByText("Part 1 of 2")).toBeVisible();
    await user.type(toolpath(), "100");
    await user.click(screen.getByRole("button", { name: /Next Part/ }));

    expect(screen.getByText("Part 2 of 2")).toBeVisible();
    expect(screen.getByText("Housing")).toBeVisible();
    expect(toolpath()).toHaveValue(null);
    expect(onPartChange).toHaveBeenCalledWith(1);

    await user.type(toolpath(), "50");
    await user.click(screen.getByRole("button", { name: "Save & Close" }));

    expect(onSave.mock.calls.map(([c]) => [c.quotePartId, c.quoteLineItemId, c.finalPrice])).toEqual([
      ["p1", 11, 215],
      ["p2", 12, 107.5],
    ]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("does not move on from a part without a price", async () => {
    const { user, onSave } = await setup();
    await user.click(screen.getByRole("button", { name: /Next Part/ }));
    expect(screen.getByText("Part 1 of 2")).toBeVisible();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("prices only the chosen part in single part mode", async () => {
    const { user, onSave } = await setup({ mode: "singlePart", currentPartIndex: 1 });
    expect(screen.getByText("Single Part Pricing")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Next Part/ })).not.toBeInTheDocument();
    await user.type(toolpath(), "10");
    await user.click(screen.getByRole("button", { name: "Save & Close" }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ quotePartId: "p2", quoteLineItemId: 12 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("works a second time, starting from what was saved", async () => {
    const { user, onSave, update } = await setup({ mode: "singlePart" });
    await user.type(toolpath(), "100");
    await user.click(screen.getByRole("button", { name: "Save & Close" }));

    update({ existingCalculations: [saved({ toolpathGrandTotal: "100.00", complexityMultiplier: "2.15" })] });
    await reopen(user);
    expect(toolpath()).toHaveValue(100);
    await user.clear(toolpath());
    await user.type(toolpath(), "200");
    await user.click(screen.getByRole("button", { name: "Save & Close" }));

    expect(onSave.mock.calls.map(([c]) => c.finalPrice)).toEqual([215, 430]);
  });

  it("reopens a saved calculation at the same price, custom multiplier included", async () => {
    await setup({
      mode: "singlePart",
      existingCalculations: [
        saved({
          leadTimeOption: "3-5 Days",
          leadTimeMultiplier: "2.50",
          smallThreadCount: 10,
          smallThreadRate: "1.00",
          mediumThreadCount: 4,
          mediumThreadRate: "0.75",
          largeThreadCount: 2,
          largeThreadRate: "3.50",
          toleranceMultiplier: "1.50",
          notes: "Two setups",
        }),
      ],
    });
    // (100 + 10 + 3 + 7) x 2.5 x 2 x 1.5
    expect(finalPrice()).toHaveTextContent("$900.00");
    expect(screen.getByLabelText(/Notes/)).toHaveValue("Two setups");
  });

  it.each([
    ["part", { quotePartId: "p2", quoteLineItemId: null }],
    ["line item", { quotePartId: null, quoteLineItemId: 12 }],
  ])("loads the calculation that belongs to the open part, matched by %s", async (_by, link) => {
    const other = { quotePartId: "p9", quoteLineItemId: 99, toolpathGrandTotal: "1.00" };
    await setup({
      currentPartIndex: 1,
      mode: "singlePart",
      existingCalculations: [saved(other), saved({ ...link, toolpathGrandTotal: "70.00" })],
    });
    expect(toolpath()).toHaveValue(70);
  });

  it("does not show another part's calculation for a part that has none", async () => {
    await setup({ currentPartIndex: 1, mode: "singlePart", existingCalculations: [saved({})] });
    expect(toolpath()).toHaveValue(null);
  });

  it("starts the next part from the defaults, not from what was entered for the previous one", async () => {
    const { user, onSave } = await setup();
    await user.type(toolpath(), "100");
    await user.type(threadCount("Medium (M4-M8)"), "4");
    await user.click(screen.getByRole("radio", { name: /3-5 Business Days/ }));
    slide(COMPLEXITY, "3");
    slide(TOLERANCE, "1.5");
    await user.click(screen.getByRole("checkbox", { name: /Non-Inventory Tooling/ }));
    await user.type(within(screen.getByText(/1.5x markup/).parentElement!).getByRole("spinbutton"), "40");
    await user.type(screen.getByLabelText(/Notes/), "First part only");
    await user.click(screen.getByRole("button", { name: /Next Part/ }));

    await user.type(toolpath(), "100");
    await user.click(screen.getByRole("button", { name: "Save & Close" }));
    expect(onSave.mock.calls[1][0]).toMatchObject({
      quotePartId: "p2",
      leadTimeOption: "7-12 Days",
      mediumThreadCount: 0,
      complexityMultiplier: 2.15,
      toleranceMultiplier: 1,
      toolingCost: null,
      finalPrice: 215,
      notes: "",
    });
  });

  it("opens on the part it is told to, also when that changes between openings", async () => {
    const { user, update } = await setup({ mode: "singlePart" });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    update({ currentPartIndex: 1 });
    await reopen(user);
    expect(screen.getByText("Housing")).toBeVisible();
  });

  it("shows a calculation that arrives after reopening, as long as nothing was typed", async () => {
    const { user, update } = await setup({ mode: "singlePart" });
    await user.type(toolpath(), "100");
    await user.click(screen.getByRole("button", { name: "Save & Close" }));
    await reopen(user);
    update({ existingCalculations: [saved({})] });
    expect(toolpath()).toHaveValue(100);
  });

  it("does not carry a custom lead time multiplier over to the next saved part", async () => {
    const { user } = await setup({
      existingCalculations: [
        saved({ leadTimeOption: "5-7 Days", leadTimeMultiplier: "3.00" }),
        saved({ quotePartId: "p2", quoteLineItemId: 12 }),
      ],
    });
    await user.click(screen.getByRole("button", { name: /Next Part/ }));
    await user.click(screen.getByRole("radio", { name: /5-7 Business Days/ }));
    // 100 x 1.5 x 2; shows 600.00 with the first part's x3
    expect(finalPrice()).toHaveTextContent("$300.00");
  });

  it("keeps what is being typed when the page refreshes after a save", async () => {
    const { user, update } = await setup();
    await user.type(toolpath(), "100");
    await user.click(screen.getByRole("button", { name: /Next Part/ }));
    await user.type(toolpath(), "75");

    // QuoteDetailPage revalidates once the save succeeds: same parts, new objects.
    update({ quoteParts: twoParts.map((p) => ({ ...p })), existingCalculations: [saved({})] });

    expect(toolpath()).toHaveValue(75);
  });

  it("forgets values typed before Cancel", async () => {
    const { user } = await setup({ mode: "singlePart", existingCalculations: [saved({})] });
    await user.clear(toolpath());
    await user.type(toolpath(), "999");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await reopen(user);
    expect(toolpath()).toHaveValue(100);
  });
});

describe("QuotePriceCalculatorModal: keyboard and double submit", () => {
  it("saves with Enter from a field, but not from the notes", async () => {
    const { user, onSave } = await setup({ mode: "singlePart" });
    await user.type(toolpath(), "100");
    await user.type(screen.getByLabelText(/Notes/), "line one{Enter}line two");
    expect(onSave).not.toHaveBeenCalled();
    await user.type(toolpath(), "{Enter}");
    expect(onSave.mock.calls[0][0]).toMatchObject({ finalPrice: 215, notes: "line one\nline two" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes without saving on Escape and on a backdrop click", async () => {
    const { user, onSave } = await setup({ mode: "singlePart" });
    await user.type(toolpath(), "100");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await reopen(user);
    await user.click(screen.getByRole("dialog").parentElement!);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("disables saving while a save is running", async () => {
    await setup({ mode: "singlePart", isSaving: true });
    expect(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();
  });

  it("does not save on Enter on the Cancel button", async () => {
    const { user, onSave } = await setup({ mode: "singlePart" });
    await user.type(toolpath(), "100");
    screen.getByRole("button", { name: "Cancel" }).focus();
    await user.keyboard("{Enter}");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("stays open on Enter with an invalid total", async () => {
    const { user } = await setup({ mode: "singlePart" });
    await user.type(toolpath(), "0{Enter}");
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  // QuoteDetailPage drops a save that arrives during another one.
  it("stays open on Enter while the previous part is still saving", async () => {
    const { user } = await setup({ currentPartIndex: 1, isSaving: true });
    await user.type(toolpath(), "50{Enter}");
    expect(screen.getByRole("dialog")).toBeVisible();
  });
});
