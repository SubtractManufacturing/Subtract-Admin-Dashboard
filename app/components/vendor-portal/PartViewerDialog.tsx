import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Maximize2, Minimize2 } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "~/components/ui/dialog";
import type { VendorJob } from "~/lib/vendor-portal/types";
import { PartFiles } from "./PartFiles";
import {
  jobLayers,
  keepRecent,
  PartLayer,
  partLayer,
  type Visit,
} from "./PartLayer";

export type Selection = {
  job: VendorJob;
  index: number;
  trigger: HTMLElement;
  base: string;
  drawingId?: string;
};
export function PartViewerDialog({
  selection,
  close,
}: {
  selection: Selection;
  close: () => void;
}) {
  const { job, trigger, base } = selection;
  const [selected, setSelected] = useState(selection.index);
  const [drawingId, setDrawingId] = useState(selection.drawingId);
  const [expanded, setExpanded] = useState(false);
  const [visits, setVisits] = useState<Visit[]>([]);
  const dialog = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const resizeFrom = useRef<DOMRect>();
  function resize(next: boolean) {
    resizeFrom.current = dialog.current?.getBoundingClientRect();
    setExpanded(next);
  }
  useLayoutEffect(() => {
    const from = resizeFrom.current;
    const sheet = dialog.current;
    const content = view.current;
    if (
      !from ||
      !sheet?.animate ||
      !content ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const to = sheet.getBoundingClientRect();
    const { width, height } = content.getBoundingClientRect();
    // Holding the content at its final size means it is redrawn only once.
    content.style.cssText = `inset: 0 auto auto 50%; width: ${width}px; height: ${height}px; margin-left: ${-width / 2}px`;
    const timing = { duration: 180, easing: "ease-out" };
    const animations = [
      sheet.animate(
        {
          width: [`${from.width}px`, `${to.width}px`],
          height: [`${from.height}px`, `${to.height}px`],
        },
        timing,
      ),
      content.animate({ opacity: [0.3, 1] }, timing),
    ];
    const release = () => content.removeAttribute("style");
    animations[0].onfinish = release;
    return () => {
      animations.forEach((animation) => animation.cancel());
      release();
    };
  }, [expanded]);

  const index = Math.min(selected, job.parts.length - 1);
  const part = job.parts.at(index);
  const drawings =
    part?.files.flatMap((file) => (file.kind === "drawing" ? [file] : [])) ??
    [];
  const drawing = drawings.find((file) => file.id === drawingId);

  // Everything the job offers now. Only layers that were opened are rendered.
  const layers = useMemo(() => jobLayers(job.parts, base), [job.parts, base]);
  const current = part && partLayer(part, base, drawing);
  const shown = current?.id;
  const recent = keepRecent(visits, shown, layers);
  if (recent !== visits) setVisits(recent);

  const onLayerError = useCallback((id: string) => {
    setVisits((old) =>
      old.map((visit) =>
        visit.id === id ? { ...visit, failed: true } : visit,
      ),
    );
  }, []);
  useLayoutEffect(() => {
    // Focus inside a layer that was just hidden would be lost to the page.
    if (view.current?.contains(document.activeElement))
      dialog.current?.focus({ preventScroll: true });
  }, [shown]);

  function showDrawing(id: string | undefined) {
    const box = view.current?.getBoundingClientRect();
    const size = box && { width: box.width, height: box.height };
    setVisits((old) =>
      old.map((visit) => (visit.id === shown ? { ...visit, size } : visit)),
    );
    setDrawingId(id);
  }
  function setIndex(next: number) {
    if (next === index) return;
    setSelected(next);
    showDrawing(
      drawingId || !job.parts[next].mesh
        ? job.parts[next].files.find((f) => f.kind === "drawing")?.id
        : undefined,
    );
  }
  if (!part) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        ref={dialog}
        className={"vp model-dialog" + (expanded ? " model-expanded" : "")}
        onEscapeKeyDown={(e) => {
          if (!expanded) return;
          e.preventDefault();
          resize(false);
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          trigger.focus({ preventScroll: true });
        }}
        onKeyDown={(e) => {
          if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
          // Arrow keys pan the drawing, and part navigation is hidden when expanded.
          if (
            expanded ||
            (drawing && stage.current?.contains(e.target as Node))
          )
            return;
          if (e.key === "ArrowRight")
            setIndex(Math.min(index + 1, job.parts.length - 1));
          if (e.key === "ArrowLeft") setIndex(Math.max(index - 1, 0));
        }}
      >
        <div className="model-title" aria-live="polite">
          <div className="model-heading">
            <DialogDescription>
              {job.orderNumber} · Part {index + 1} of {job.parts.length}
              {job.nda && " · NDA · Keep this work off social media."}
            </DialogDescription>
            <DialogTitle>{part.name}</DialogTitle>
          </div>
          {!!drawings.length && (
            <div className="part-views" role="group" aria-label="Part views">
              {(part.mesh || part.thumbnailId) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-pressed={!drawing}
                  onClick={() => showDrawing(undefined)}
                >
                  {part.mesh ? "3D model" : "Image"}
                </Button>
              )}
              {drawings.map((file, i) => (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  key={file.id}
                  aria-pressed={file === drawing}
                  onClick={() => showDrawing(file.id)}
                >
                  Drawing{drawings.length > 1 ? " " + (i + 1) : ""}
                </Button>
              ))}
            </div>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          className="model-expand"
          aria-label={expanded ? "Restore viewer" : "Expand viewer"}
          onClick={() => resize(!expanded)}
        >
          {expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
          <span>{expanded ? "Restore" : "Expand"}</span>
        </Button>
        <div
          ref={stage}
          className="model-stage"
          tabIndex={drawing ? -1 : undefined}
        >
          <div ref={view} className="model-view">
            {/* Sorted so React never moves a layer, which would reset its scroll. */}
            {[...recent]
              .sort((a, b) => (a.id < b.id ? -1 : 1))
              .map(({ id, size }) => {
                const active = id === shown;
                return (
                  <div
                    key={id}
                    className="model-layer"
                    data-active={active || undefined}
                    style={
                      active ? undefined : { ...size, visibility: "hidden" }
                    }
                  >
                    <PartLayer
                      {...(active ? current! : layers.get(id)!)}
                      onError={onLayerError}
                    />
                  </div>
                );
              })}
          </div>
        </div>
        {!expanded && (
          <div className="model-details">
            <dl className="model-specs">
              {[
                ["Quantity", part.quantity],
                ["Material", part.material],
                ["Finish", part.finishing],
                ["Tolerance", part.tolerance],
              ].map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>
                    {typeof value === "string"
                      ? value.trim() || "Not specified"
                      : (value ?? "Not specified")}
                  </dd>
                </div>
              ))}
            </dl>
            <PartFiles part={part} base={base} />
            {job.parts.length > 1 && (
              <div className="model-step">
                <Button
                  variant="outline"
                  disabled={!index}
                  onClick={() => setIndex(index - 1)}
                >
                  <ChevronLeft size={16} />
                  <span>Previous</span>
                </Button>
                <span>
                  {index + 1} / {job.parts.length}
                </span>
                <Button
                  variant="outline"
                  disabled={index === job.parts.length - 1}
                  onClick={() => setIndex(index + 1)}
                >
                  <span>Next</span>
                  <ChevronRight size={16} />
                </Button>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
