// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Customer } from "~/lib/customers";
import { deferred, fieldUnder, renderInApp } from "~/test/components-harness";
import NewQuoteModal from "./NewQuoteModal";

const customers = [
  { id: "cust-1", displayName: "Acme Widgets", email: "buyer@acme.test" },
  { id: "cust-2", displayName: "No Mail LLC", email: null },
] as Customer[];

const file = (name: string) => new File([`content of ${name}`], name);

/** Mimics the quotes list: the modal stays mounted while closed. */
function QuotesPage({ onSuccess, ...props }: Partial<ComponentProps<typeof NewQuoteModal>>) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button onClick={() => setOpen(true)}>New Quote</button>
      <NewQuoteModal
        customers={customers}
        outboundEmailEnabled
        quoteManualReceivedTemplateConfigured
        {...props}
        isOpen={open}
        onClose={() => setOpen(false)}
        onSuccess={(id) => {
          onSuccess?.(id);
          setOpen(false);
        }}
      />
    </>
  );
}

function setup(
  props: Partial<ComponentProps<typeof NewQuoteModal>> = {},
  options: Parameters<typeof renderInApp>[1] = {},
) {
  const onSuccess = vi.fn();
  const app = renderInApp(<QuotesPage onSuccess={onSuccess} {...props} />, options);
  const { user } = app;
  return {
    ...app,
    onSuccess,
    async upload(...names: string[]) {
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      await user.upload(input, names.map(file));
    },
    async skipParts() {
      await user.click(screen.getByRole("button", { name: /Create Empty Quote/ }));
      await screen.findByRole("heading", { name: /Customer Information/ });
    },
    async toCustomer() {
      await user.click(await screen.findByRole("button", { name: "Continue to Customer" }));
      await screen.findByRole("heading", { name: /Customer Information/ });
    },
    async pickCustomer(name: string) {
      await user.click(screen.getByPlaceholderText("Search for a customer..."));
      await user.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));
    },
    async toReview() {
      await user.click(screen.getByRole("button", { name: "Review Quote" }));
      await screen.findByRole("heading", { name: /Review & Submit/ });
    },
    create: () => user.click(screen.getByRole("button", { name: "Create RFQ" })),
  };
}

let alerts: string[];
beforeEach(() => {
  alerts = [];
  vi.stubGlobal("alert", (message: string) => alerts.push(message));
  vi.stubGlobal("confirm", vi.fn(() => true));
});
afterEach(() => vi.unstubAllGlobals());

describe("NewQuoteModal: what is submitted", () => {
  it("creates an empty quote for an existing customer", async () => {
    const page = setup();
    await page.skipParts();
    expect(screen.getByRole("button", { name: "Review Quote" })).toBeDisabled();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    await page.create();

    await waitFor(() => expect(page.onSuccess).toHaveBeenCalledTimes(1));
    expect(page.submissions).toHaveLength(1);
    expect(page.submissions[0]).toMatchObject({
      path: "/quotes/new",
      fields: { intent: "createWithParts", customerId: "cust-1", partsCount: "0" },
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("sends each uploaded CAD file with its own edited name, quantity and specs", async () => {
    const page = setup();
    await page.upload("bracket.step", "lid.stl");
    await screen.findByRole("heading", { name: "Configure Parts (2 total)" });

    fireEvent.change(fieldUnder("Part Name"), { target: { value: "Bracket rev B" } });
    fireEvent.change(fieldUnder("Quantity"), { target: { value: "25" } });
    await page.toCustomer();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    expect(screen.getByText("Quantity: 25")).toBeVisible();
    await page.create();

    await waitFor(() => expect(page.submissions).toHaveLength(1));
    const { fields, form } = page.submissions[0];
    expect(fields).toMatchObject({
      partsCount: "2",
      "parts[0][file]": "bracket.step",
      "parts[0][name]": "Bracket rev B",
      "parts[0][quantity]": "25",
      "parts[0][mode]": "cad",
      "parts[1][file]": "lid.stl",
      "parts[1][name]": "lid",
      "parts[1][quantity]": "1",
      "parts[1][mode]": "cad",
    });
    expect(await (form.get("parts[0][file]") as File).text()).toBe("content of bracket.step");
  });

  it.each([
    [["print.pdf", "detail.png"], "drawing_only", undefined, 2],
    [["bracket.step", "print.pdf"], "cad_with_drawings", "bracket.step", 1],
  ])("makes one part from %j (%s)", async (names, mode, cad, drawings) => {
    const page = setup();
    await page.upload(...names);
    await page.toCustomer();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    expect(screen.getByText(`Drawings: ${drawings} file(s)`)).toBeVisible();
    await page.create();

    await waitFor(() => expect(page.submissions).toHaveLength(1));
    const { fields } = page.submissions[0];
    expect(fields.partsCount).toBe("1");
    expect(fields["parts[0][mode]"]).toBe(mode);
    expect(fields["parts[0][file]"]).toBe(cad);
    expect(Object.keys(fields).filter((k) => k.includes("[drawings]"))).toHaveLength(drawings);
  });

  it("creates a new customer along with the quote", async () => {
    const page = setup();
    await page.skipParts();
    await page.user.click(screen.getByRole("radio", { name: "Create New Customer" }));
    fireEvent.change(fieldUnder("Company/Name"), { target: { value: "Newco" } });
    expect(screen.getByRole("button", { name: "Review Quote" })).toBeDisabled();
    fireEvent.change(fieldUnder("Email"), { target: { value: "hi@newco.test" } });
    fireEvent.change(fieldUnder("ZIP Code"), { target: { value: "47302" } });
    await page.toReview();
    await page.create();

    await waitFor(() => expect(page.submissions).toHaveLength(1));
    const { fields } = page.submissions[0];
    expect(fields).toMatchObject({
      createCustomer: "true",
      customerName: "Newco",
      customerEmail: "hi@newco.test",
      customerZipCode: "47302",
      partsCount: "0",
    });
    expect(fields).not.toHaveProperty("customerId");
  });

  it("leaves out a part removed after confirming, and keeps it when the prompt is dismissed", async () => {
    const page = setup();
    await page.upload("a.step", "b.step");
    await screen.findByRole("heading", { name: "Configure Parts (2 total)" });
    vi.mocked(confirm).mockReturnValueOnce(false);
    await page.user.click(screen.getAllByRole("button", { name: "Remove part" })[0]);
    expect(screen.getByRole("heading", { name: "Configure Parts (2 total)" })).toBeVisible();
    await page.user.click(screen.getAllByRole("button", { name: "Remove part" })[0]);
    expect(screen.getByRole("heading", { name: "Configure Parts (1 total)" })).toBeVisible();

    await page.toCustomer();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    await page.create();
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields).toMatchObject({ partsCount: "1", "parts[0][file]": "b.step" });
  });

  it("rejects a drop without any supported file", async () => {
    setup();
    const zone = screen.getByText("Upload Part Files").parentElement!;
    fireEvent.drop(zone, { dataTransfer: { files: [file("notes.txt")] } });
    expect(alerts[0]).toMatch(/No supported files/);
    expect(screen.getByRole("heading", { name: /Upload Parts/ })).toBeVisible();
  });
});

describe("NewQuoteModal: assigning mixed files", () => {
  async function assign() {
    const page = setup();
    await page.upload("a.step", "b.step", "a.pdf");
    await screen.findByRole("heading", { name: /Assign files to line items/ });
    const rows = () => screen.getAllByRole("row").slice(1);
    const select = (row: number, column: "cad" | "drawing") =>
      within(rows()[row]).getAllByRole("combobox")[column === "cad" ? 0 : 1];
    return { ...page, rows, select, next: () => page.user.click(screen.getByRole("button", { name: /Continue to configure/ })) };
  }

  it("does not continue while a file is unassigned or a line is empty", async () => {
    const page = await assign();
    await page.next();
    expect(alerts.pop()).toBe('Assign every drawing file: "a.pdf" is not assigned to a line item.');

    await page.user.click(screen.getByRole("button", { name: "Add line item" }));
    await page.next();
    expect(alerts.pop()).toMatch(/^Line item 3 must have a CAD file or a drawing/);
    expect(page.rows()).toHaveLength(3);
  });

  it("offers a file to one line only and submits the pairing", async () => {
    const page = await assign();
    expect(within(page.select(0, "cad")).queryByRole("option", { name: "b.step" })).not.toBeInTheDocument();
    await page.user.selectOptions(page.select(1, "drawing"), "a.pdf");
    expect(within(page.select(0, "drawing")).queryByRole("option", { name: "a.pdf" })).not.toBeInTheDocument();
    await page.next();
    await page.toCustomer();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    await page.create();

    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields).toMatchObject({
      "parts[0][file]": "a.step",
      "parts[0][mode]": "cad",
      "parts[1][file]": "b.step",
      "parts[1][mode]": "cad_with_drawings",
      "parts[1][drawings][0]": "a.pdf",
    });
  });
});

describe("NewQuoteModal: acknowledgment email", () => {
  async function reviewFor(customer: string, props: Partial<ComponentProps<typeof NewQuoteModal>> = {}) {
    const page = setup(props);
    await page.skipParts();
    await page.pickCustomer(customer);
    await page.toReview();
    return page;
  }

  it("is sent by default with an idempotency key, and not when unticked", async () => {
    const page = await reviewFor("Acme Widgets");
    const checkbox = screen.getByRole("checkbox", { name: /Send Confirmation Email/ });
    expect(checkbox).toBeChecked();
    await page.create();
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields.sendQuoteReceivedEmail).toBe("true");
    expect(page.submissions[0].fields.quoteReceivedIdempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("is not sent when unticked", async () => {
    const page = await reviewFor("Acme Widgets");
    await page.user.click(screen.getByRole("checkbox", { name: /Send Confirmation Email/ }));
    await page.create();
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields).not.toHaveProperty("sendQuoteReceivedEmail");
  });

  it.each<[string, Partial<ComponentProps<typeof NewQuoteModal>>, RegExp]>([
    ["No Mail LLC", {}, /Customer has no email address/],
    ["Acme Widgets", { outboundEmailEnabled: false }, /Outbound email is disabled/],
    ["Acme Widgets", { quoteManualReceivedTemplateConfigured: false }, /Configure a quote received template/],
  ])("is not offered for %s with %j", async (customer, props, reason) => {
    const page = await reviewFor(customer, props);
    const checkbox = screen.getByRole("checkbox", { name: /Send Confirmation Email/ });
    expect(checkbox).toBeDisabled();
    expect(checkbox).not.toBeChecked();
    expect(screen.getByText(reason)).toBeVisible();
    await page.create();
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields).not.toHaveProperty("sendQuoteReceivedEmail");
  });

  it("tells the operator when the quote was created but the email failed", async () => {
    const page = setup({}, { respond: () => ({ success: true, emailWarning: "mailbox full" }) });
    await page.skipParts();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    await page.create();
    await waitFor(() => expect(alerts).toHaveLength(1));
    expect(alerts[0]).toMatch(/Quote was created, but .*mailbox full/);
    expect(page.onSuccess).toHaveBeenCalledTimes(1);
  });
});

describe("NewQuoteModal: failure, double submit and reopening", () => {
  it("keeps everything entered when the server refuses", async () => {
    const page = setup({}, { respond: () => ({ error: "Storage is down" }) });
    await page.upload("a.step");
    await page.toCustomer();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    await page.create();
    await waitFor(() => expect(alerts).toEqual(["Failed to create quote: Storage is down"]));
    expect(page.onSuccess).not.toHaveBeenCalled();
    expect(screen.getByText("Parts (1)")).toBeVisible();
    expect(screen.getByText("Acme Widgets")).toBeVisible();
  });

  it("cannot be submitted twice while the server is working", async () => {
    const answer = deferred<unknown>();
    const page = setup({}, { respond: () => answer.promise });
    await page.skipParts();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    await page.create();
    const button = await screen.findByRole("button", { name: "Creating..." });
    expect(button).toBeDisabled();
    await page.user.click(button);
    await act(async () => answer.resolve({ success: true }));
    await waitFor(() => expect(page.onSuccess).toHaveBeenCalledTimes(1));
    expect(page.submissions).toHaveLength(1);
  });

  it("creates one quote for a double click and stays open until the server has answered", async () => {
    const answer = deferred<unknown>();
    const page = setup({}, { respond: () => answer.promise });
    await page.skipParts();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    await page.user.dblClick(screen.getByRole("button", { name: "Create RFQ" }));
    await page.user.click(screen.getByRole("button", { name: "Close modal" }));
    expect(screen.getByText("Acme Widgets")).toBeVisible();
    await act(async () => answer.resolve({ success: true }));
    await waitFor(() => expect(page.onSuccess).toHaveBeenCalledTimes(1));
    expect(page.submissions).toHaveLength(1);
  });

  it("cannot be submitted again while the page refreshes", async () => {
    const refresh = deferred();
    const page = setup({}, { revalidate: () => refresh.promise });
    await page.skipParts();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    await page.create();
    // The quote exists now; the list is still reloading.
    await waitFor(() => expect(page.revalidations()).toBe(1));
    const button = await screen.findByRole("button", { name: /Create RFQ|Creating/ });
    await page.user.click(button);
    refresh.resolve();
    await waitFor(() => expect(page.onSuccess).toHaveBeenCalled());
    expect(page.submissions).toHaveLength(1);
  });

  it("starts from scratch after being closed half way", async () => {
    const page = setup();
    await page.upload("a.step");
    await page.toCustomer();
    await page.pickCustomer("Acme Widgets");
    await page.user.click(screen.getByRole("button", { name: "Close modal" }));
    await page.user.click(screen.getByRole("button", { name: "New Quote" }));
    expect(screen.getByRole("heading", { name: /Upload Parts/ })).toBeVisible();
    await page.skipParts();
    expect(screen.getByPlaceholderText("Search for a customer...")).toHaveValue("");
  });

  it("stays open when opened again after creating a quote", async () => {
    const page = setup();
    await page.skipParts();
    await page.pickCustomer("Acme Widgets");
    await page.toReview();
    await page.create();
    await waitFor(() => expect(page.onSuccess).toHaveBeenCalledTimes(1));

    await page.user.click(screen.getByRole("button", { name: "New Quote" }));
    await act(async () => {});
    expect(page.onSuccess).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("Escape in the customer list closes only the list and keeps the uploaded parts", async () => {
    const page = setup();
    await page.upload("a.step");
    await page.toCustomer();
    await page.user.click(screen.getByPlaceholderText("Search for a customer..."));
    await page.user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("names the file pickers on the assignment step", async () => {
    const page = setup();
    await page.upload("a.step", "b.step", "a.pdf");
    await screen.findByRole("heading", { name: /Assign files to line items/ });
    for (const picker of screen.getAllByRole("combobox")) expect(picker).toHaveAccessibleName();
  });
});
