import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import {
  ChevronLeft,
  ChevronRight,
  Minus,
  MoveHorizontal,
  Plus,
  Scan,
} from "lucide-react";
import { Button } from "~/components/ui/button";
import { PDF_UNITS, PdfSheet } from "./PdfSheet";
import { resolveZoom, type Sheet, type Size, type Zoom } from "./drawing-zoom";

export type Drawing =
  | { src: string; width: number; height: number }
  | { document: PDFDocumentProxy; page: PDFPageProxy };

type Point = { x: number; y: number };
/** Keeps a spot on the sheet, given as fractions, under a screen position. */
type Anchor = { at: Point; screen: Point };

const STEP = 1.25;

function measure(drawing: Drawing, page?: PDFPageProxy): Sheet {
  if (page) {
    const { width, height } = page.getViewport({ scale: PDF_UNITS });
    return { width, height, readable: 1.25 };
  }
  const { width, height } = drawing as Size;
  // Scans have no reliable physical size, so aim for a readable width.
  return { width, height, readable: Math.min(1, 1000 / width) };
}

export function DrawingViewer({
  drawing,
  name,
  onError,
}: {
  drawing: Drawing;
  name: string;
  onError: () => void;
}) {
  const pdf = "document" in drawing ? drawing : undefined;
  const [page, setPage] = useState(pdf?.page);
  const [pageNumber, setPageNumber] = useState(1);
  const [readyPage, setReadyPage] = useState<PDFPageProxy>();
  const [area, setArea] = useState<Size>();
  const [view, setView] = useState<{ zoom: Zoom; anchor?: Anchor }>({
    zoom: "auto",
  });
  const frame = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const pinch = useRef<{ distance: number; scale: number; at: Point }>();

  const pages = pdf?.document.numPages ?? 1;
  const sheet = measure(drawing, page);
  const zoom = area && resolveZoom(view.zoom, sheet, area);

  useLayoutEffect(() => {
    const element = frame.current!;
    const update = () =>
      setArea((old) => {
        const { clientWidth: width, clientHeight: height } = element;
        return old?.width === width && old.height === height
          ? old
          : { width, height };
      });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Runs after the new size is laid out and before it is painted.
  const measured = !!area;
  useLayoutEffect(() => {
    const element = scroller.current!;
    if (!measured) return;
    if (!view.anchor) {
      element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2;
      element.scrollTop = 0;
      return;
    }
    const { at, screen } = view.anchor;
    const box = paper.current!.getBoundingClientRect();
    element.scrollLeft += box.left + at.x * box.width - screen.x;
    element.scrollTop += box.top + at.y * box.height - screen.y;
  }, [view, page, measured]);

  function onSheet(screen: Point): Point {
    const box = paper.current!.getBoundingClientRect();
    return {
      x: (screen.x - box.left) / box.width,
      y: (screen.y - box.top) / box.height,
    };
  }
  function zoomBy(factor: number, screen?: Point) {
    if (!area) return;
    const box = scroller.current!.getBoundingClientRect();
    const point = screen ?? {
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
    };
    const anchor = { at: onSheet(point), screen: point };
    setView((old) => {
      const { scale, min, max } = resolveZoom(old.zoom, sheet, area);
      return {
        zoom: Math.min(Math.max(scale * factor, min), max),
        anchor,
      };
    });
  }

  // React's wheel listener is passive and cannot stop the page from zooming.
  useEffect(() => {
    const element = scroller.current!;
    function onWheel(event: WheelEvent) {
      const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      if (!event.ctrlKey && (event.shiftKey || sideways)) return;
      event.preventDefault();
      const pixels = event.deltaY * (event.deltaMode ? 33 : 1);
      const speed = event.ctrlKey ? 0.01 : 0.002;
      const limited = Math.min(Math.max(pixels * speed, -0.4), 0.4);
      zoomBy(Math.exp(-limited), { x: event.clientX, y: event.clientY });
    }
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  });

  useEffect(() => {
    if (!pdf) return;
    let current = true;
    pdf.document.getPage(pageNumber).then(
      (next) => current && setPage(next),
      () => current && onError(),
    );
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onError changes identity on every render
  }, [pdf?.document, pageNumber]);

  function goTo(next: number) {
    setPageNumber(next);
    setView((old) => ({ zoom: old.zoom }));
  }

  function startPinch() {
    const [a, b] = [...pointers.current.values()];
    pinch.current =
      b && zoom
        ? { distance: gap(a, b), scale: zoom.scale, at: onSheet(middle(a, b)) }
        : undefined;
  }
  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button) return;
    // Leave the scrollbars alone.
    const box = event.currentTarget.getBoundingClientRect();
    if (
      event.clientX - box.left > event.currentTarget.clientWidth ||
      event.clientY - box.top > event.currentTarget.clientHeight
    )
      return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    startPinch();
  }
  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const last = pointers.current.get(event.pointerId);
    if (!last) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    if (!pinch.current) {
      event.currentTarget.scrollLeft -= point.x - last.x;
      event.currentTarget.scrollTop -= point.y - last.y;
      return;
    }
    const [a, b] = [...pointers.current.values()];
    const { distance, scale, at } = pinch.current;
    setView({
      zoom: (scale * gap(a, b)) / distance,
      anchor: { at, screen: middle(a, b) },
    });
  }
  function onPointerEnd(event: PointerEvent<HTMLDivElement>) {
    if (pointers.current.delete(event.pointerId)) startPinch();
  }

  const label =
    `Drawing for ${name}` + (pages > 1 ? `, page ${pageNumber}` : "");
  const size = zoom && {
    width: sheet.width * zoom.scale,
    height: sheet.height * zoom.scale,
  };
  return (
    <div className="drawing-viewer">
      <div className="drawing-tools" role="group" aria-label="Drawing controls">
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Fit sheet"
            aria-pressed={zoom?.mode === "sheet"}
            onClick={() => setView({ zoom: "sheet" })}
          >
            <Scan size={17} />
            <span>Fit sheet</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Fit width"
            aria-pressed={zoom?.mode === "width"}
            onClick={() => setView({ zoom: "width" })}
          >
            <MoveHorizontal size={17} />
            <span>Fit width</span>
          </Button>
        </div>
        {pages > 1 && (
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Previous page"
              disabled={pageNumber === 1}
              onClick={() => goTo(pageNumber - 1)}
            >
              <ChevronLeft size={17} />
            </Button>
            <span className="drawing-value" aria-live="polite">
              <span className="sr-only">Page </span>
              {pageNumber} / {pages}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Next page"
              disabled={pageNumber === pages}
              onClick={() => goTo(pageNumber + 1)}
            >
              <ChevronRight size={17} />
            </Button>
          </div>
        )}
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Zoom out"
            disabled={!zoom || zoom.scale <= zoom.min}
            onClick={() => zoomBy(1 / STEP)}
          >
            <Minus size={17} />
          </Button>
          <span className="drawing-value">
            <span className="sr-only">Zoom </span>
            {zoom && Math.round(zoom.scale * 100)}%
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Zoom in"
            disabled={!zoom || zoom.scale >= zoom.max}
            onClick={() => zoomBy(STEP)}
          >
            <Plus size={17} />
          </Button>
        </div>
      </div>
      <div className="drawing-frame" ref={frame}>
        {/* Focusable so the arrow keys scroll the sheet. */}
        {/* eslint-disable jsx-a11y/no-noninteractive-tabindex, jsx-a11y/no-noninteractive-element-interactions */}
        <div
          className="drawing-scroll"
          ref={scroller}
          role="region"
          aria-label="Drawing sheet"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            if (event.key === "+" || event.key === "=") zoomBy(STEP);
            else if (event.key === "-") zoomBy(1 / STEP);
            else if (event.key === "0") setView({ zoom: "sheet" });
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
        >
          {/* eslint-enable jsx-a11y/no-noninteractive-tabindex, jsx-a11y/no-noninteractive-element-interactions */}
          <div className="drawing-center">
            <div className="drawing-paper" ref={paper} style={size}>
              {"src" in drawing ? (
                <img
                  src={drawing.src}
                  alt={label}
                  draggable={false}
                  onError={onError}
                />
              ) : (
                <div className="drawing-layer" role="img" aria-label={label}>
                  {page && zoom && (
                    <PdfSheet
                      key={page.pageNumber}
                      page={page}
                      sheet={sheet}
                      scale={zoom.scale}
                      area={area}
                      onReady={() => setReadyPage(page)}
                      onError={onError}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
        {page && readyPage !== page && (
          <p className="drawing-loading" role="status">
            Loading drawing…
          </p>
        )}
      </div>
    </div>
  );
}

function gap(a: Point, b: Point) {
  return Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1);
}
function middle(a: Point, b: Point) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}
