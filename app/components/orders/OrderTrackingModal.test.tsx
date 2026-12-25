// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { useFetcher } from "@remix-run/react";
import { act, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { describe, expect, it } from "vitest";

import { renderInApp, type Submission } from "~/test/components-harness";
import OrderTrackingModal, { type OrderTrackingActionData } from "./OrderTrackingModal";

type Props = ComponentProps<typeof OrderTrackingModal>;
type Existing = Props["existingTrackingNumbers"];

const UPS = "1Z999AA10123456784";
const saved: Existing = [
  { id: 1, trackingNumber: UPS, carrier: "UPS" },
  { id: 2, trackingNumber: "FREIGHT-7", carrier: "OTHER", carrierDetails: { name: "Old Dominion" } },
];

function setup(
  { existingTrackingNumbers = [], ...props }: Partial<Pick<Props, "mode" | "existingTrackingNumbers" | "disabled">> = {},
  respond: (s: Submission) => unknown = () => ({ success: true }),
) {
  let reload = () => {};
  function Page() {
    const fetcher = useFetcher<OrderTrackingActionData>();
    const [open, setOpen] = useState(true);
    const [existing, setExisting] = useState(existingTrackingNumbers);
    // A page refresh brings the same rows in a new array.
    reload = () => setExisting((rows) => rows.map((row) => ({ ...row })));
    return (
      <>
        <button onClick={() => setOpen(true)}>Open</button>
        <OrderTrackingModal
          mode="manage"
          {...props}
          existingTrackingNumbers={existing}
          isOpen={open}
          onClose={() => setOpen(false)}
          fetcher={fetcher}
        />
      </>
    );
  }
  const app = renderInApp(<Page />, { respond });
  const row = (index: number) => within(screen.getAllByRole("listitem")[index]);
  return {
    ...app,
    number: (index: number) => row(index).getByPlaceholderText("Enter tracking number"),
    carrier: (index: number) => row(index).findByRole("combobox"),
    remove: (index: number) => app.user.click(row(index).getByRole("button", { name: "Remove tracking number" })),
    add: () => app.user.click(screen.getByRole("button", { name: "Add tracking number" })),
    save: () => app.user.click(screen.getByRole("button", { name: "Save" })),
    /** The form stays locked until the page has reloaded after a save. */
    unlocked: () => screen.findByRole("button", { name: "Save" }),
    refreshPage: () => act(() => reload()),
  };
}

const sent = ({ fields }: Submission) => ({
  intent: fields.intent,
  added: JSON.parse(fields.newTrackingEntries),
  changed: JSON.parse(fields.updatedTrackingEntries),
  deleted: JSON.parse(fields.deletedIds),
  override: fields.skipTrackingOverride,
});

describe("OrderTrackingModal", () => {
  it("adds, edits and removes numbers in one save, sending only what changed", async () => {
    const page = setup({ existingTrackingNumbers: [...saved, { id: 3, trackingNumber: "KEEP", carrier: "DHL" }] });
    await page.remove(0);
    await page.user.type(page.number(1), "8");
    await page.add();
    await page.user.type(page.number(3), " 9400111899223344556677 ");
    expect(await page.carrier(3)).toHaveValue("USPS");
    await page.save();

    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(sent(page.submissions[0])).toEqual({
      intent: "manageTrackingNumbers",
      added: [{ trackingNumber: "9400111899223344556677", carrier: "USPS", carrierDetails: null }],
      changed: [{ id: 2, trackingNumber: "FREIGHT-78", carrier: "OTHER", carrierDetails: { name: "Old Dominion" } }],
      deleted: [1],
      override: undefined,
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("does not delete a number whose removal was undone", async () => {
    const page = setup({ existingTrackingNumbers: saved });
    await page.remove(0);
    expect(page.number(0)).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await page.user.click(screen.getByRole("button", { name: "Undo" }));
    expect(page.number(0)).toBeEnabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("keeps the saved number when its field is emptied", async () => {
    const page = setup({ existingTrackingNumbers: saved });
    await page.user.clear(page.number(0));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await page.user.selectOptions(await page.carrier(0), "DHL");
    await page.save();
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(sent(page.submissions[0]).changed).toEqual([
      { id: 1, trackingNumber: UPS, carrier: "DHL", carrierDetails: null },
    ]);
  });

  it("cannot save a new number without a carrier, nor an other carrier without its name", async () => {
    const page = setup();
    await page.add();
    await page.user.type(page.number(0), "ABC");
    const carrier = await page.carrier(0);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await page.user.selectOptions(carrier, "OTHER");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await page.user.type(screen.getByPlaceholderText("Carrier name"), " Estes ");
    await page.save();
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(sent(page.submissions[0]).added).toEqual([
      { trackingNumber: "ABC", carrier: "OTHER", carrierDetails: { name: "Estes" } },
    ]);
  });

  it("does not replace a carrier chosen by hand when it recognises the number", async () => {
    const page = setup();
    await page.add();
    await page.user.selectOptions(await page.carrier(0), "DHL");
    await page.user.type(page.number(0), UPS);
    expect(await page.carrier(0)).toHaveValue("DHL");
  });

  it("shows the server's error, keeps the entry and allows another try", async () => {
    let failing = true;
    const page = setup({ existingTrackingNumbers: saved }, () => (failing ? { error: "Number already used" } : { success: true }));
    await page.user.type(page.number(0), "X");
    await page.save();
    expect(await screen.findByText("Number already used")).toBeVisible();
    expect(page.number(0)).toHaveValue(`${UPS}X`);
    await page.unlocked();
    failing = false;
    await page.save();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("does not show the last error when opened again", async () => {
    const page = setup({ existingTrackingNumbers: saved }, () => ({ error: "Number already used" }));
    await page.remove(0);
    await page.save();
    await screen.findByText("Number already used");
    await page.unlocked();
    await page.user.click(screen.getByRole("button", { name: "Cancel" }));
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.queryByText("Number already used")).not.toBeInTheDocument();
    expect(page.number(0)).toBeEnabled();
  });

  it("locks everything for an archived order", () => {
    const page = setup({ existingTrackingNumbers: saved, disabled: true, mode: "advance" });
    expect(screen.getByText("Archived orders cannot be updated.")).toBeVisible();
    expect(page.number(0)).toBeDisabled();
    for (const name of ["Ship Order", "Ship without tracking", "Add tracking number"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
  });

  it.fails("BUG: a page refresh throws away tracking numbers that are not saved yet", async () => {
    const page = setup({ existingTrackingNumbers: saved });
    await page.user.type(page.number(0), "X");
    page.refreshPage();
    expect(page.number(0)).toHaveValue(`${UPS}X`);
  });

  it.fails("BUG: after one save the dialog closes itself as soon as it is opened again", async () => {
    const page = setup({ existingTrackingNumbers: saved });
    await page.remove(0);
    await page.save();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("dialog", { name: "Tracking Numbers" })).toBeInTheDocument();
  });

  it.fails("BUG: number, carrier and carrier name have no accessible name", async () => {
    const page = setup({ existingTrackingNumbers: [saved[1]] });
    expect(page.number(0)).toHaveAccessibleName(/tracking/i);
    expect(await page.carrier(0)).toHaveAccessibleName(/carrier/i);
  });
});

describe("OrderTrackingModal when shipping", () => {
  it("ships only once a number is entered", async () => {
    const page = setup({ mode: "advance" });
    const ship = () => screen.getByRole("button", { name: "Ship Order" });
    expect(ship()).toBeDisabled();
    await page.add();
    await page.user.type(page.number(0), UPS);
    await waitFor(() => expect(ship()).toBeEnabled());
    await page.user.dblClick(ship());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(page.submissions.map(sent)).toEqual([
      { intent: "shipOrder", added: [{ trackingNumber: UPS, carrier: "UPS", carrierDetails: null }], changed: [], deleted: [], override: undefined },
    ]);
  });

  it("asks before shipping without tracking", async () => {
    const page = setup({ mode: "advance" });
    await page.user.click(screen.getByRole("button", { name: "Ship without tracking" }));
    const question = screen.getByText(/without any tracking numbers/).closest<HTMLElement>('[role="dialog"]')!;
    expect(page.submissions).toHaveLength(0);
    await page.user.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(page.submissions).toHaveLength(0);

    await page.user.click(screen.getByRole("button", { name: "Ship without tracking" }));
    await page.user.click(screen.getByRole("button", { name: "Okay, ship anyway" }));
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(sent(page.submissions[0])).toMatchObject({ intent: "shipOrder", added: [], override: "true" });
  });

  it.fails("BUG: when shipping without tracking fails, nobody is told", async () => {
    const page = setup({ mode: "advance" }, () => ({ error: "Order has no vendor" }));
    await page.user.click(screen.getByRole("button", { name: "Ship without tracking" }));
    await page.user.click(screen.getByRole("button", { name: "Okay, ship anyway" }));
    expect(await screen.findByText("Order has no vendor")).toBeVisible();
  });

  it.fails("BUG: the dialog stays open after shipping without tracking worked", async () => {
    const page = setup({ mode: "advance" });
    await page.user.click(screen.getByRole("button", { name: "Ship without tracking" }));
    await page.user.click(screen.getByRole("button", { name: "Okay, ship anyway" }));
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});
