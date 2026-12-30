// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawingPreview } from "./DrawingPreview";

const { openPdf } = vi.hoisted(() => ({ openPdf: vi.fn() }));
vi.mock("./drawing-pdf.client", () => ({ openPdf }));

type Render = {
  canvas: HTMLCanvasElement;
  viewport: { scale: number; offsetX: number; offsetY: number };
};

/** A PDF whose pages have the given sizes in CSS pixels at 100%. */
function pdf(...sizes: [number, number][]) {
  const renders: Render[] = [];
  const cancel = vi.fn();
  const pages = sizes.map(([width, height], index) => ({
    pageNumber: index + 1,
    getViewport: ({ scale, offsetX = 0, offsetY = 0 }: Render["viewport"]) => ({
      width: width * scale * 0.75,
      height: height * scale * 0.75,
      scale,
      offsetX,
      offsetY,
    }),
    render: vi.fn((options: Render) => {
      renders.push(options);
      return { promise: Promise.resolve(), cancel };
    }),
  }));
  const destroy = vi.fn(async () => {});
  openPdf.mockReturnValue({
    promise: Promise.resolve({
      numPages: pages.length,
      getPage: async (number: number) => pages[number - 1],
    }),
    destroy,
  });
  return { renders, destroy, pages, cancel };
}
function respond(type: string, status = 200) {
  return vi
    .mocked(fetch)
    .mockImplementation(
      async () =>
        new Response("file", { status, headers: { "Content-Type": type } }),
    );
}
const button = (name: string) => screen.getByRole("button", { name });
const paper = () =>
  document.querySelector<HTMLElement>(".drawing-paper")!.style;
const canvases = () => document.querySelectorAll("canvas");

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  openPdf.mockReset();
  // Leaves 1000 by 800 pixels after the margin around the sheet.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1032);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(832);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens a PDF from one request and redraws it as the zoom changes", async () => {
  const user = userEvent.setup();
  const { renders } = pdf([1000, 500]);
  respond("application/pdf");
  render(<DrawingPreview url="/files/a?view=1" name="Bracket" />);

  expect(screen.getByRole("status")).toHaveTextContent("Loading drawing");
  expect(
    await screen.findByRole("img", { name: "Drawing for Bracket" }),
  ).toBeVisible();
  await waitFor(() => expect(canvases()).toHaveLength(1));
  expect(screen.queryByRole("status")).toBeNull();
  expect(button("Fit sheet")).toHaveAttribute("aria-pressed", "true");
  expect(button("Zoom out")).toBeDisabled();
  expect(renders[0].canvas.width).toBe(1000);
  expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();

  await user.click(button("Zoom in"));
  expect(screen.getByText("125%")).toBeVisible();
  expect(paper().width).toBe("1250px");
  await waitFor(() => expect(renders.at(-1)!.canvas.width).toBe(1250));
  await user.click(button("Fit sheet"));
  expect(paper().width).toBe("1000px");
  expect(fetch).toHaveBeenCalledOnce();
});

it("opens portrait prints at a readable size", async () => {
  const user = userEvent.setup();
  pdf([600, 1200]);
  respond("application/pdf");
  render(<DrawingPreview url="/files/a" name="Bracket" />);
  expect(await screen.findByText("125%")).toBeVisible();
  await user.click(button("Fit width"));
  expect(paper().width).toBe("1000px");
  expect(button("Fit width")).toHaveAttribute("aria-pressed", "true");
  await user.click(button("Fit sheet"));
  expect(paper().height).toBe("800px");
});

it("keeps canvases small and sharpens only the visible part when zoomed", async () => {
  const { renders } = pdf([4000, 2000]);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      return this.className === "drawing-scroll"
        ? new DOMRect(0, 0, 1032, 832)
        : new DOMRect(-800, -400, 16000, 8000);
    },
  );
  respond("application/pdf");
  render(<DrawingPreview url="/files/a" name="Bracket" />);
  const sheet = await screen.findByRole("region", { name: "Drawing sheet" });
  await waitFor(() => expect(canvases()).toHaveLength(1));
  for (let i = 0; i < 20; i++) fireEvent.keyDown(sheet, { key: "+" });
  expect(screen.getByText("800%")).toBeVisible();

  await waitFor(() => expect(canvases()).toHaveLength(2));
  for (const { canvas } of renders)
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(8_010_000);
  const { canvas, viewport } = renders.at(-1)!;
  expect([canvas.width, canvas.height]).toEqual([1032, 832]);
  expect(viewport.scale).toBeCloseTo((8 * 96) / 72);
  expect([viewport.offsetX, viewport.offsetY]).toEqual([-800, -400]);

  fireEvent.keyDown(sheet, { key: "0" });
  await waitFor(() => expect(canvases()).toHaveLength(1));
});

it("zooms with the wheel and drags the sheet", async () => {
  pdf([1000, 500]);
  respond("application/pdf");
  render(<DrawingPreview url="/files/a" name="Bracket" />);
  const sheet = await screen.findByRole("region", { name: "Drawing sheet" });
  const wheel = new WheelEvent("wheel", {
    deltaY: -100,
    cancelable: true,
    bubbles: true,
  });
  act(() => void sheet.dispatchEvent(wheel));
  expect(wheel.defaultPrevented).toBe(true);
  expect(screen.getByText("122%")).toBeVisible();

  sheet.setPointerCapture = vi.fn();
  sheet.scrollLeft = 100;
  sheet.scrollTop = 100;
  const at = (clientX: number, clientY: number, pointerId = 1) => ({
    pointerId,
    clientX,
    clientY,
  });
  fireEvent.pointerDown(sheet, at(200, 200));
  fireEvent.pointerMove(sheet, at(170, 180));
  expect([sheet.scrollLeft, sheet.scrollTop]).toEqual([130, 120]);

  // A second finger turns the drag into a pinch.
  fireEvent.pointerDown(sheet, at(270, 180, 2));
  fireEvent.pointerMove(sheet, at(370, 180, 2));
  expect(screen.getByText("244%")).toBeVisible();
  fireEvent.pointerUp(sheet, at(370, 180, 2));
  fireEvent.pointerUp(sheet, at(170, 180));
  const { scrollLeft } = sheet;
  fireEvent.pointerMove(sheet, at(0, 0));
  expect(sheet.scrollLeft).toBe(scrollLeft);
});

it("moves between the pages of a PDF", async () => {
  const user = userEvent.setup();
  const { pages } = pdf([1000, 500], [500, 500]);
  respond("application/pdf");
  render(<DrawingPreview url="/files/a" name="Bracket" />);
  expect(
    await screen.findByRole("img", { name: "Drawing for Bracket, page 1" }),
  ).toBeVisible();
  expect(button("Previous page")).toBeDisabled();
  await user.click(button("Next page"));
  await waitFor(() => expect(pages[1].render).toHaveBeenCalled());
  expect(
    screen.getByRole("img", { name: "Drawing for Bracket, page 2" }),
  ).toBeVisible();
  expect(paper().width).toBe("800px");
  expect(button("Next page")).toBeDisabled();
});

it("resets for a new drawing and stops the previous one", async () => {
  const user = userEvent.setup();
  const first = pdf([1000, 500]);
  respond("application/pdf");
  const view = render(<DrawingPreview url="/files/a" name="Bracket" />);
  await screen.findByText("100%");
  await user.click(button("Zoom in"));
  expect(first.destroy).not.toHaveBeenCalled();

  const second = pdf([1000, 500]);
  view.rerender(<DrawingPreview url="/files/b" name="Bracket" />);
  expect(first.destroy).toHaveBeenCalledOnce();
  expect(screen.getByRole("status")).toHaveTextContent("Loading drawing");
  expect(await screen.findByText("100%")).toBeVisible();
  view.unmount();
  expect(second.destroy).toHaveBeenCalledOnce();
});

it("cancels the request when closed early", () => {
  vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
  const view = render(<DrawingPreview url="/files/a" name="Bracket" />);
  const { signal } = vi.mocked(fetch).mock.calls[0][1]!;
  view.unmount();
  expect(signal!.aborted).toBe(true);
  expect(openPdf).not.toHaveBeenCalled();
});

it("shows images in the same viewer", async () => {
  vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue();
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(
    2000,
  );
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(
    1000,
  );
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  respond("image/png");
  const view = render(<DrawingPreview url="/files/a" name="Bracket" />);
  const image = await screen.findByRole("img", { name: "Drawing for Bracket" });
  expect(screen.getByText("50%")).toBeVisible();
  expect(openPdf).not.toHaveBeenCalled();
  view.unmount();
  expect(revoke).toHaveBeenCalledWith(image.getAttribute("src"));
});

it.each([
  ["the request fails", "application/pdf", 404],
  ["the format is unsupported", "image/svg+xml", 200],
  ["the PDF is damaged", "application/pdf", 200],
])("points to the download when %s", async (_, type, status) => {
  openPdf.mockImplementation(() => ({
    promise: Promise.reject(new Error("Invalid PDF")),
    destroy: async () => {},
  }));
  respond(type, status);
  const onError = vi.fn();
  render(<DrawingPreview url="/files/a" name="Bracket" onError={onError} />);
  expect(await screen.findByText(/Preview unavailable/)).toHaveTextContent(
    "Download the drawing to view it.",
  );
  expect(onError).toHaveBeenCalled();
});
