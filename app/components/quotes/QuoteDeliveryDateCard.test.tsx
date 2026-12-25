// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { QuoteWithRelations } from "~/lib/quotes";
import { deferred, fieldUnder, renderInApp, type Submission } from "~/test/components-harness";
import QuoteDeliveryDateCard from "./QuoteDeliveryDateCard";

vi.mock("~/lib/business-days", () => import("~/test/components-business-days"));
// Role queries over a month of day buttons are slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const quote = (min: number | null, max: number | null) =>
  ({ id: 3, leadTimeBusinessDaysMin: min, leadTimeBusinessDaysMax: max }) as QuoteWithRelations;

function setup(
  props: Partial<ComponentProps<typeof QuoteDeliveryDateCard>> = {},
  respond?: (s: Submission) => unknown,
) {
  const onSaved = vi.fn();
  function Page() {
    const [shown, setShown] = useState(true);
    const close = () => setShown(false);
    if (!shown) return <p>Closed</p>;
    return <QuoteDeliveryDateCard quote={quote(3, 5)} variant="modal" onCancel={close} onSaved={() => { onSaved(); close(); }} {...props} />;
  }
  const app = renderInApp(<Page />, { respond });
  return { ...app, onSaved, day: (name: RegExp) => app.user.click(screen.getByRole("button", { name })) };
}
const min = () => fieldUnder(/Minimum Lead Time|Lead Time Min/);
const max = () => fieldUnder(/Maximum Lead Time|Lead Time Max/);

// Thursday, 5 March 2026, noon in New York. Business days after it: 6, 9, 10, 11, 12, 13, 16 ...
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-05T17:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("QuoteDeliveryDateCard", () => {
  it("shows the delivery window for the saved lead time", () => {
    setup({ variant: "summary" });
    expect(screen.getByText("March 10–12, 2026")).toBeVisible();
  });

  it("says so when no lead time is set", () => {
    setup({ variant: "summary", quote: quote(null, null) });
    expect(screen.getByText("No estimated delivery set")).toBeVisible();
  });

  it("previews and saves a new lead time once, then closes", async () => {
    const answer = deferred<unknown>();
    const page = setup({}, () => answer.promise);
    await page.user.clear(max());
    await page.user.type(max(), "7");
    expect(screen.getByText("March 10–16, 2026")).toBeVisible();
    await page.user.dblClick(screen.getByRole("button", { name: "Save Lead Time" }));
    expect(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();
    await act(async () => answer.resolve({ success: true }));
    expect(await screen.findByText("Closed")).toBeVisible();
    expect(page.onSaved).toHaveBeenCalledOnce();
    expect(page.submissions.map((s) => s.fields)).toEqual([
      { intent: "updateEstimatedDelivery", leadTimeBusinessDaysMin: "3", leadTimeBusinessDaysMax: "7" },
    ]);
  });

  it("cannot save a maximum below the minimum, or a missing value", async () => {
    const page = setup();
    await page.user.clear(max());
    expect(screen.getByRole("button", { name: "Save Lead Time" })).toBeDisabled();
    await page.user.type(max(), "2");
    expect(screen.getByText(/Maximum lead time must be greater/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Save Lead Time" })).toBeDisabled();
  });

  it("offers only business days from today on", () => {
    setup();
    expect(screen.getByRole("button", { name: /March 4th, 2026/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /March 7th, 2026/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /March 9th, 2026/ })).toBeEnabled();
  });

  it("clears the window", async () => {
    const page = setup();
    await page.day(/^Clear$/);
    expect(min()).toHaveValue(null);
    expect(screen.getByText("Select a range")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save Lead Time" })).toBeDisabled();
  });

  it("moves the start of the window to a clicked earlier day", async () => {
    const page = setup();
    await page.day(/March 9th, 2026/);
    expect(screen.getByText("March 9–12, 2026")).toBeVisible();
  });

  it.fails("BUG: the second click moves the start again, so a window cannot be picked start first", async () => {
    const page = setup({ quote: quote(null, null) });
    await page.day(/March 9th, 2026/);
    await page.day(/March 13th, 2026/);
    expect(screen.getByText("March 9–13, 2026")).toBeVisible();
  });

  it.fails("BUG: a date picked in the calendar is saved as a lead time one business day too long", async () => {
    const page = setup({ quote: quote(null, null) });
    await page.day(/March 9th, 2026/); // Friday the 6th is the first business day after today, Monday the 9th the second.
    await page.user.click(screen.getByRole("button", { name: "Save Lead Time" }));
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields).toMatchObject({ leadTimeBusinessDaysMin: "2", leadTimeBusinessDaysMax: "2" });
  });

  it.fails("BUG: a refused save shows no error", async () => {
    const page = setup({}, () => ({ error: "Quote is locked" }));
    await page.user.click(screen.getByRole("button", { name: "Save Lead Time" }));
    expect(await screen.findByText("Quote is locked")).toBeVisible();
  });

  it.fails("BUG: the lead time fields have no accessible name", () => {
    setup();
    expect(min()).toHaveAccessibleName("Minimum Lead Time");
  });
});
