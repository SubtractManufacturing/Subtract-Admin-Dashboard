// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { VendorJob } from "~/lib/vendor-portal/types";
import { PartViewerDialog } from "./PartViewerDialog";

// Records what each viewer does, by the URL it shows.
const { log, fail } = vi.hoisted(() => ({
  log: { opened: [], closed: [], rendered: [] } as Record<
    "opened" | "closed" | "rendered",
    string[]
  >,
  fail: new Map<string, () => void>(),
}));
type ViewerProps = { url: string; onError: () => void };
function useViewer({ url, onError }: ViewerProps) {
  log.rendered.push(url);
  useEffect(() => {
    log.opened.push(url);
    return () => void log.closed.push(url);
  }, [url]);
  useEffect(() => void fail.set(url, onError));
}
vi.mock("./PartScene", () => ({
  default: function Scene(props: ViewerProps) {
    useViewer(props);
    return (
      <button type="button" data-url={props.url}>
        Rotate left
      </button>
    );
  },
}));
vi.mock("./DrawingPreview", () => ({
  DrawingPreview: function Drawing(props: ViewerProps) {
    useViewer(props);
    return <button type="button">{props.url}</button>;
  },
}));

function part(name: string, drawings: string[]) {
  return {
    id: name,
    name,
    quantity: 4,
    material: "6061",
    finishing: "Anodized",
    tolerance: "±0.01",
    mesh: { id: `mesh-${name}`, format: "stl" },
    files: [
      { id: `cad-${name}`, kind: "cad" },
      ...drawings.map((id) => ({ id, kind: "drawing" })),
    ],
  };
}
const job = {
  orderNumber: "SO-42",
  nda: true,
  parts: [
    part("Plate", ["plate-1"]),
    part("Bracket", ["bracket-1", "bracket-2"]),
    part("Cover", ["cover-1"]),
  ],
} as unknown as VendorJob;

const close = vi.fn();
let trigger: HTMLButtonElement;
beforeEach(() => {
  close.mockClear();
  for (const list of Object.values(log)) list.length = 0;
  trigger = document.body.appendChild(document.createElement("button"));
});
afterEach(() => trigger.remove());

function open(index: number, drawingId?: string) {
  return render(
    <PartViewerDialog
      selection={{ job, index, drawingId, trigger, base: "/files/" }}
      close={close}
    />,
  );
}
const button = (name: string) => screen.getByRole("button", { name });

it("stays expanded across views without reloading, then restores the details", async () => {
  const user = userEvent.setup();
  open(1, "bracket-1");
  const preview = button("/files/bracket-1?view=1");
  const expand = button("Expand viewer");
  expand.focus();
  await user.keyboard("{Enter}");

  expect(button("Restore viewer")).toBe(expand);
  expect(expand).toHaveFocus();
  expect(button("/files/bracket-1?view=1")).toBe(preview);
  expect(screen.getByRole("dialog", { name: "Bracket" })).toBeVisible();
  expect(screen.getByText(/NDA · Keep this work off/)).toBeVisible();
  expect(button("Close viewer")).toBeVisible();
  expect(screen.queryByText("Anodized")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();

  await user.click(button("Drawing 2"));
  expect(button("/files/bracket-2?view=1")).toBeVisible();
  await user.click(button("3D model"));
  expect(
    await screen.findByRole("button", { name: "Rotate left" }),
  ).toBeVisible();
  expect(button("Restore viewer")).toBe(expand);
  expect(screen.queryByText("Anodized")).toBeNull();

  await user.click(button("Restore viewer"));
  for (const value of ["4", "6061", "Anodized", "±0.01"])
    expect(screen.getByText(value)).toBeVisible();
  expect(screen.getAllByRole("link")).toHaveLength(3);
  expect(button("Next")).toBeEnabled();
});

it("restores on the first Escape and closes on the second", async () => {
  const user = userEvent.setup();
  const view = open(0, "plate-1");
  await user.click(button("Expand viewer"));
  await user.keyboard("{Escape}");
  expect(button("Expand viewer")).toHaveFocus();
  expect(close).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  expect(close).toHaveBeenCalledOnce();
  view.unmount();
  await vi.waitFor(() => expect(trigger).toHaveFocus());
});

it("changes parts with arrow keys only outside the drawing", async () => {
  const user = userEvent.setup();
  open(1, "bracket-1");
  const title = () => screen.getByRole("dialog").querySelector("h2");
  const preview = button("/files/bracket-1?view=1");
  fireEvent.keyDown(preview, { key: "ArrowRight" });
  fireEvent.keyDown(preview.parentElement!, { key: "ArrowLeft" });
  expect(title()).toHaveTextContent("Bracket");

  await user.click(button("Expand viewer"));
  await user.keyboard("{ArrowRight}");
  expect(title()).toHaveTextContent("Bracket");
  await user.click(button("Restore viewer"));

  fireEvent.keyDown(button("Drawing 1"), { key: "ArrowLeft", altKey: true });
  expect(title()).toHaveTextContent("Bracket");
  fireEvent.keyDown(button("Drawing 1"), { key: "ArrowRight" });
  expect(title()).toHaveTextContent("Cover");
  expect(button("/files/cover-1?view=1")).toBeVisible();
});

it("keeps changing parts with arrow keys from the 3D controls until expanded", async () => {
  const user = userEvent.setup();
  open(0);
  const rotate = () => screen.findByRole("button", { name: "Rotate left" });
  fireEvent.keyDown(await rotate(), { key: "ArrowRight" });
  expect(screen.getByRole("dialog", { name: "Bracket" })).toBeVisible();
  await user.click(button("Expand viewer"));
  fireEvent.keyDown(await rotate(), { key: "ArrowRight" });
  expect(screen.getByRole("dialog", { name: "Bracket" })).toBeVisible();
});

it.each([false, true])(
  "resizes with reduced motion set to %s",
  async (reduced) => {
    const user = userEvent.setup();
    const animate = vi.fn(() => ({ cancel: vi.fn() }));
    const original = Element.prototype.animate;
    Element.prototype.animate =
      animate as unknown as typeof Element.prototype.animate;
    const media = vi
      .spyOn(window, "matchMedia")
      .mockReturnValue({ matches: reduced } as MediaQueryList);
    try {
      open(0, "plate-1");
      expect(animate).not.toHaveBeenCalled();
      await user.click(button("Expand viewer"));
      expect(button("Restore viewer")).toBeVisible();
      expect(animate).toHaveBeenCalledTimes(reduced ? 0 : 2);
    } finally {
      media.mockRestore();
      Element.prototype.animate = original;
    }
  },
);

const drawingUrl = (id: string) => `/files/${id}?view=1`;
const rotate = () => screen.findByRole("button", { name: "Rotate left" });
const layers = () =>
  [...document.querySelectorAll<HTMLElement>(".model-layer")].map(
    ({ textContent, firstElementChild }) =>
      firstElementChild?.getAttribute("data-url") ?? textContent,
  );
function dialog(next: VendorJob, base = "/files/") {
  return (
    <PartViewerDialog
      selection={{ job: next, index: 0, trigger, base }}
      close={close}
    />
  );
}

it("returns to an opened view without touching it", async () => {
  const user = userEvent.setup();
  const moved = vi.spyOn(Node.prototype, "insertBefore");
  open(1, "bracket-1");
  const drawing = button(drawingUrl("bracket-1"));
  const layer = drawing.parentElement!;
  expect(log.opened).toEqual([drawingUrl("bracket-1")]);

  await user.click(button("3D model"));
  const model = await rotate();
  await user.click(button("Drawing 2"));
  const rendered = log.rendered.length;
  moved.mockClear();
  for (const name of ["3D model", "Drawing 1", "3D model", "Drawing 1"])
    await user.click(button(name));

  expect(button(drawingUrl("bracket-1"))).toBe(drawing);
  expect(drawing.parentElement).toBe(layer);
  expect(model).toBeInTheDocument();
  expect(log.rendered).toHaveLength(rendered);
  expect(log.opened).toHaveLength(3);
  expect(log.closed).toEqual([]);
  // Moving a node would reset the scroll position inside it.
  expect(moved.mock.calls.some(([node]) => node.contains(layer))).toBe(false);
  moved.mockRestore();
});

it("hides inactive views from everyone but keeps their size", async () => {
  const user = userEvent.setup();
  const rect = vi
    .spyOn(Element.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 900, 600));
  open(0, "plate-1");
  const drawing = button(drawingUrl("plate-1"));
  const layer = drawing.parentElement!;
  await user.click(button("3D model"));
  await rotate();
  rect.mockRestore();

  expect(screen.queryByRole("button", { name: /plate-1/ })).toBeNull();
  expect(drawing).not.toBeVisible();
  expect(layer).toHaveStyle({
    visibility: "hidden",
    width: "900px",
    height: "600px",
  });
  expect(layer.style.display).toBe("");
  // The fade follows this mark, so it plays each time the view is shown.
  expect(layer).not.toHaveAttribute("data-active");
  await user.click(button("Drawing"));
  expect(drawing).toBeVisible();
  expect(layer.style.cssText).toBe("");
  expect(layer).toHaveAttribute("data-active");
});

it("moves focus out of a view it hides", async () => {
  open(0);
  const model = await rotate();
  model.focus();
  fireEvent.keyDown(model, { key: "ArrowRight" });
  expect(model).toBeInTheDocument();
  expect(screen.getByRole("dialog", { name: "Bracket" })).toHaveFocus();
});

it("opens only visited views and keeps the latest three with two models", async () => {
  const user = userEvent.setup();
  open(0);
  await rotate();
  expect(layers()).toEqual(["/files/mesh-Plate"]);
  await user.click(button("Next"));
  await rotate();
  await user.click(button("Next"));
  await rotate();
  expect(layers()).toEqual(["/files/mesh-Bracket", "/files/mesh-Cover"]);
  expect(log.closed).toEqual(["/files/mesh-Plate"]);

  await user.click(button("Drawing"));
  await user.click(button("Previous"));
  expect(layers()).toEqual([
    drawingUrl("bracket-1"),
    drawingUrl("cover-1"),
    "/files/mesh-Cover",
  ]);
  await user.click(button("Drawing 2"));
  expect(log.closed.slice(1)).toEqual([
    "/files/mesh-Bracket",
    "/files/mesh-Cover",
  ]);
  expect(layers()).toHaveLength(3);
});

it("drops only the files that fresh job data changes", async () => {
  const user = userEvent.setup();
  const revise = (change: (next: VendorJob) => void = () => {}) => {
    const next = structuredClone(job);
    change(next);
    return dialog(next);
  };
  const view = render(revise());
  await rotate();
  await user.click(button("Drawing"));
  const drawing = button(drawingUrl("plate-1"));
  view.rerender(revise());
  expect(log.opened).toHaveLength(2);
  expect(log.closed).toEqual([]);

  // A hidden file that is revised is not loaded again until it is opened.
  const revised = (next: VendorJob) => {
    next.parts[0].mesh!.previewKey = "2";
  };
  view.rerender(revise(revised));
  expect(layers()).toEqual([drawingUrl("plate-1")]);
  expect(button(drawingUrl("plate-1"))).toBe(drawing);
  view.rerender(revise());
  expect(log.opened).toHaveLength(2);

  view.rerender(
    revise((next) => {
      next.parts[0].files = next.parts[0].files.map((file) =>
        file.kind === "drawing" ? { ...file, previewKey: "2" } : file,
      );
    }),
  );
  expect(button(drawingUrl("plate-1"))).not.toBe(drawing);
  expect(log.closed).toEqual(["/files/mesh-Plate", drawingUrl("plate-1")]);

  view.rerender(revise((next) => (next.parts = [])));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(layers()).toEqual([]);
});

it("keeps nothing from another job or account", async () => {
  const user = userEvent.setup();
  const view = render(dialog(job));
  await rotate();
  await user.click(button("Drawing"));
  view.rerender(dialog(job, "/other/"));
  expect(layers()).toEqual(["/other/plate-1?view=1"]);
  view.rerender(dialog(job));
  expect(layers()).toEqual([drawingUrl("plate-1")]);
});

it("keeps a failed view on screen and retries when it is opened again", async () => {
  const user = userEvent.setup();
  open(0, "plate-1");
  const drawing = button(drawingUrl("plate-1"));
  act(() => fail.get(drawingUrl("plate-1"))!());
  expect(button(drawingUrl("plate-1"))).toBe(drawing);
  await user.click(button("3D model"));
  await rotate();
  expect(layers()).toEqual(["/files/mesh-Plate"]);
  await user.click(button("Drawing"));
  expect(button(drawingUrl("plate-1"))).not.toBe(drawing);

  // One that fails while hidden is ready to retry straight away.
  act(() => fail.get("/files/mesh-Plate")!());
  expect(layers()).toEqual([drawingUrl("plate-1")]);
});

it("releases every view on close and starts again when reopened", async () => {
  const user = userEvent.setup();
  const view = open(0, "plate-1");
  await user.click(button("3D model"));
  await rotate();
  view.unmount();
  expect([...log.closed].sort()).toEqual([...log.opened].sort());
  open(0);
  await rotate();
  expect(layers()).toEqual(["/files/mesh-Plate"]);
  expect(log.opened).toHaveLength(3);
});
