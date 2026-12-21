// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import TransactionAddresses from "./TransactionAddresses";

vi.mock("@remix-run/react", () => ({ useFetcher: () => ({ Form: "form", state: "idle" }) }));
afterEach(cleanup);

const shipping = { line1: "Old site", line2: null, city: "Denver", state: "CO", postalCode: null, country: "US" };
const review = {
  id: "review", orderId: 7, role: "shipping" as const,
  address: { ...shipping, line1: "New site" }, currentDefault: shipping,
};
const data = { accountId: "customer", shipping, billing: null, addresses: [], reviews: [review] };

describe("transaction address review", () => {
  it("offers only a transaction choice on a later Net 30 quote", () => {
    render(<TransactionAddresses type="quote" id={7} data={data} locked={false} />);
    expect(screen.getByText("Old site, Denver, CO")).toBeVisible();
    expect(screen.queryByText("Use default")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review shipping change" }));
    expect(screen.getByText(/A previous order/)).toBeVisible();
    expect(screen.getByText("Use checkout address")).toHaveValue("useLast");
    expect(screen.getByText("Use default")).toHaveValue("useDefault");
    expect(screen.queryByText("Make default")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change shipping address" }));
    expect(screen.getByLabelText(/Street address/)).toBeRequired();
    expect(screen.queryByText("Use default")).toBeNull();
  });

  it("allows a decision on the original order without editing locked addresses", () => {
    render(<TransactionAddresses type="order" id={7} data={{ ...data, shipping: review.address }} locked />);
    fireEvent.click(screen.getByRole("button", { name: "Review shipping change" }));
    expect(screen.getByText("Make default")).toHaveValue("makeDefault");
    expect(screen.getByText("This order only")).toHaveValue("once");
    expect(screen.queryByText("Change")).toBeNull();
  });

  it("does not prompt for locked quotes", () => {
    render(<TransactionAddresses type="quote" id={8} data={data} locked />);
    expect(screen.queryByRole("button", { name: "Review shipping change" })).toBeNull();
    fireEvent.click(screen.getByText("Old site, Denver, CO"));
    expect(screen.getByText("Bill to")).toBeVisible();
    expect(screen.queryByText("Change")).toBeNull();
  });
});
