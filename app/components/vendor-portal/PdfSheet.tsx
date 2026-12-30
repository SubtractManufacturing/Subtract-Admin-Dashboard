import { useEffect, useRef } from "react";
import type { PDFPageProxy, RenderTask } from "pdfjs-dist";
import type { Size } from "./drawing-zoom";

/** PDF points to CSS pixels. */
export const PDF_UNITS = 96 / 72;
// Stays well under the canvas limit on phones and tablets.
const MAX_PIXELS = 8_000_000;
const SETTLE_MS = 120;

type Box = Size & { x: number; y: number };

/**
 * Draws the whole page within the pixel budget. When the zoom needs more, a
 * second canvas redraws just the visible part at full resolution.
 */
export function PdfSheet({
  page,
  sheet,
  scale,
  area,
  onReady,
  onError,
}: {
  page: PDFPageProxy;
  sheet: Size;
  scale: number;
  area: Size;
  onReady: () => void;
  onError: () => void;
}) {
  const base = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const drawn = useRef<number>();
  const callbacks = useRef({ onReady, onError });
  useEffect(() => {
    callbacks.current = { onReady, onError };
  });

  const { width, height } = sheet;
  useEffect(() => {
    const scroller = base.current!.closest(".drawing-scroll")!;
    let turn = 0;
    let timer: number | undefined;
    let task: RenderTask | undefined;

    async function paint(layer: HTMLElement, box: Box, wanted: number) {
      const started = turn;
      const resolution = limit(wanted, box);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(box.width * resolution));
      canvas.height = Math.max(1, Math.round(box.height * resolution));
      task = page.render({
        canvas,
        viewport: page.getViewport({
          scale: resolution * PDF_UNITS,
          offsetX: -box.x * resolution,
          offsetY: -box.y * resolution,
        }),
      });
      await task.promise;
      if (started !== turn) return false;
      // Percentages keep the old image in place while the next one renders.
      Object.assign(canvas.style, {
        left: `${(box.x / width) * 100}%`,
        top: `${(box.y / height) * 100}%`,
        width: `${(box.width / width) * 100}%`,
        height: `${(box.height / height) * 100}%`,
      });
      layer.replaceChildren(canvas);
      return true;
    }

    async function draw() {
      const wanted = scale * (window.devicePixelRatio || 1);
      const full = { x: 0, y: 0, width, height };
      const resolution = limit(wanted, full);
      if (drawn.current !== resolution) {
        if (!(await paint(base.current!, full, resolution))) return;
        drawn.current = resolution;
        callbacks.current.onReady();
      }
      if (resolution === wanted) {
        detail.current!.replaceChildren();
        return;
      }
      const box = visibleBox(scroller, base.current!, scale);
      if (box) await paint(detail.current!, box, wanted);
    }

    function schedule(delay: number) {
      const next = ++turn;
      task?.cancel();
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        draw().catch(() => {
          if (next === turn) callbacks.current.onError();
        });
      }, delay);
    }
    function onScroll() {
      if (drawn.current !== scale * (window.devicePixelRatio || 1))
        schedule(SETTLE_MS);
    }

    schedule(drawn.current ? SETTLE_MS : 0);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      turn++;
      task?.cancel();
      window.clearTimeout(timer);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [page, width, height, scale, area]);

  return (
    <>
      <div className="drawing-layer" ref={base} />
      <div className="drawing-layer" ref={detail} />
    </>
  );
}

function limit(resolution: number, { width, height }: Size) {
  return Math.min(resolution, Math.sqrt(MAX_PIXELS / (width * height)));
}

function visibleBox(
  scroller: Element,
  layer: Element,
  scale: number,
): Box | null {
  const view = scroller.getBoundingClientRect();
  const page = layer.getBoundingClientRect();
  const left = Math.max(view.left, page.left);
  const top = Math.max(view.top, page.top);
  const width = Math.min(view.right, page.right) - left;
  const height = Math.min(view.bottom, page.bottom) - top;
  if (width <= 0 || height <= 0) return null;
  return {
    x: (left - page.left) / scale,
    y: (top - page.top) / scale,
    width: width / scale,
    height: height / scale,
  };
}
