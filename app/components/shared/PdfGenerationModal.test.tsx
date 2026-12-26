// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deferred, renderInApp } from "~/test/components-harness";
import { stubPdfServer } from "~/test/components-pdf";
import PdfGenerationModal from "./PdfGenerationModal";

function setup({ children = <p>Total $5.00</p>, ...props }: Partial<ComponentProps<typeof PdfGenerationModal>> = {}) {
  function Page() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open</button>
        <PdfGenerationModal
          title="Generate Invoice PDF"
          apiEndpoint="/orders/O-105"
          intent="generateInvoice"
          {...props}
          isOpen={open}
          onClose={() => setOpen(false)}
        >
          {children}
        </PdfGenerationModal>
      </>
    );
  }
  const app = renderInApp(<Page />);
  return { ...app, generate: () => app.user.click(screen.getByRole("button", { name: "Generate PDF" })) };
}
const dialogClosed = () => waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PdfGenerationModal", () => {
  it("sends what is on screen, edits included, then downloads, reloads the page and closes", async () => {
    const server = stubPdfServer();
    const page = setup({ formFields: { presetId: "paid" } });
    screen.getByText("Total $5.00").textContent = "Total $6.00";
    await page.generate();
    await dialogClosed();

    expect(server.requests).toHaveLength(1);
    const [{ url, form, html }] = server.requests;
    expect(url).toBe("/orders/O-105?_data=routes/_protected.orders.$orderId");
    expect(form.get("intent")).toBe("generateInvoice");
    expect(form.get("presetId")).toBe("paid");
    expect(html.body.textContent).toBe("Total $6.00");
    expect(server.downloads).toEqual(["O-105.pdf"]);
    expect(page.revalidations()).toBe(1);
  });

  it("does not download when the page turned that off", async () => {
    const server = stubPdfServer();
    const page = setup({ autoDownload: false, apiEndpoint: "/quotes/3" });
    await page.generate();
    await dialogClosed();
    expect(server.requests[0].url).toBe("/quotes/3?_data=routes/_protected.quotes.$quoteId");
    expect(server.downloads).toEqual([]);
  });

  it("removes hints nobody filled in and keeps the ones that were", async () => {
    const server = stubPdfServer();
    const page = setup({
      children: (
        <>
          <p><span className="placeholder-text">Email</span></p>
          <p><span className="placeholder-text">555-0100</span></p>
          <p><span className="placeholder-text" data-default-text="N/A">N/A</span></p>
          <p><span>Phone</span></p>
        </>
      ),
    });
    await page.generate();
    await waitFor(() => expect(server.requests).toHaveLength(1));
    expect(Array.from(server.requests[0].html.querySelectorAll("p"), (p) => p.textContent)).toEqual(["555-0100", "Phone"]);
    expect(screen.getByText("Email")).toBeInTheDocument();
  });

  it("embeds pictures and leaves out those that cannot be loaded", async () => {
    const server = stubPdfServer();
    const page = setup({
      children: (
        <>
          <img src="/subtract-logo.png" alt="logo" />
          <img src="https://cdn.test/broken.png" alt="part" />
        </>
      ),
    });
    await page.generate();
    await waitFor(() => expect(server.requests).toHaveLength(1));
    const images = Array.from(server.requests[0].html.querySelectorAll("img"), (img) => [img.alt, img.getAttribute("src")]);
    expect(images).toEqual([["logo", "data:image/png;base64,AAAA"]]);
  });

  it.each([
    ["a JSON error", () => Response.json({ error: "No template" }, { status: 400 }), "No template"],
    ["a text error", () => new Response("Out of memory", { status: 500 }), "Out of memory"],
    ["an empty error", () => new Response("", { status: 502, statusText: "Bad Gateway" }), "Server returned 502: Bad Gateway"],
    ["an error answered as success", () => Response.json({ error: "Storage full" }), "Storage full"],
    ["no file", () => Response.json({}), "No download URL in response"],
    ["no connection", () => Promise.reject(new Error("Network down")), "Network down"],
  ])("shows %s and lets the user try again", async (_case, answer, message) => {
    const server = stubPdfServer(answer);
    const page = setup();
    await page.generate();
    expect(await screen.findByText(message)).toBeVisible();
    expect(server.downloads).toEqual([]);
    expect(page.revalidations()).toBe(0);
    await page.generate();
    expect(server.requests).toHaveLength(2);
  });

  it("generates one file for a double click and cannot be cancelled halfway", async () => {
    const answer = deferred<Response>();
    const server = stubPdfServer(() => answer.promise);
    const page = setup();
    await page.user.dblClick(screen.getByRole("button", { name: "Generate PDF" }));
    expect(screen.getByRole("button", { name: "Generating..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await act(async () => answer.resolve(Response.json({ downloadUrl: "/f" })));
    await dialogClosed();
    expect(server.requests).toHaveLength(1);
    expect(server.downloads).toEqual(["document.pdf"]);
  });

  it("does not show the last error when opened again", async () => {
    stubPdfServer(() => Response.json({ error: "No template" }));
    const page = setup();
    await page.generate();
    await screen.findByText("No template");
    await page.user.click(screen.getByRole("button", { name: "Cancel" }));
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.queryByText("No template")).not.toBeInTheDocument();
  });

  it("stays open when opened again within 3 seconds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubPdfServer();
    const page = setup();
    await page.generate();
    await dialogClosed();
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("says when the finished PDF could not be downloaded, and stays open", async () => {
    stubPdfServer(undefined, () => new Response("File not found", { status: 404 }));
    const page = setup();
    await page.generate();
    expect(await screen.findByText(/File not found/)).toBeVisible();
    await waitFor(() => expect(page.revalidations()).toBe(1));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
