import { lazy, Suspense, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "~/components/ui/dialog";
import type { VendorJob } from "~/lib/vendor-portal/types";
import { PartFiles } from "./PartFiles";
import { DrawingPreview } from "./DrawingPreview";

const Scene = lazy(() => import("./PartScene"));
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
  function setIndex(next: number) {
    if (next === index) return;
    setSelected(next);
    setDrawingId(
      drawingId || !job.parts[next].mesh
        ? job.parts[next].files.find((f) => f.kind === "drawing")?.id
        : undefined,
    );
  }
  const index = Math.min(selected, job.parts.length - 1);
  const part = job.parts[index];
  if (!part) return null;
  const drawings = part.files.filter((file) => file.kind === "drawing");
  const drawing = drawings.find((file) => file.id === drawingId);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className="vp model-dialog"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          trigger.focus({ preventScroll: true });
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight")
            setIndex(Math.min(index + 1, job.parts.length - 1));
          if (e.key === "ArrowLeft") setIndex(Math.max(index - 1, 0));
        }}
      >
        <div className="model-title" aria-live="polite">
          <DialogDescription>
            {job.orderNumber} · Part {index + 1} of {job.parts.length}
            {job.nda && " · NDA · Keep this work off social media."}
          </DialogDescription>
          <DialogTitle>{part.name}</DialogTitle>
          {!!drawings.length && (
            <div className="part-views" role="group" aria-label="Part views">
              {(part.mesh || part.thumbnailId) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-pressed={!drawing}
                  onClick={() => setDrawingId(undefined)}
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
                  onClick={() => setDrawingId(file.id)}
                >
                  Drawing{drawings.length > 1 ? " " + (i + 1) : ""}
                </Button>
              ))}
            </div>
          )}
        </div>
        <div className="model-stage">
          {drawing ? (
            <DrawingPreview
              key={drawing.id}
              url={base + drawing.id}
              name={part.name}
            />
          ) : part.mesh ? (
            <Suspense fallback={<p role="status">Loading 3D viewer…</p>}>
              <Scene
                key={index}
                url={base + part.mesh.id}
                format={part.mesh.format}
                material={part.material}
              />
            </Suspense>
          ) : (
            <>
              {part.thumbnailId && (
                <img
                  key={part.thumbnailId}
                  className="absolute inset-0 h-full w-full object-contain p-12"
                  src={base + part.thumbnailId}
                  alt={part.name}
                  onError={(event) => {
                    event.currentTarget.hidden = true;
                  }}
                />
              )}
              <p className="absolute bottom-0" role="status">
                3D preview unavailable for this part.
              </p>
            </>
          )}
        </div>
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
              Previous
            </Button>
            <span>
              {index + 1} / {job.parts.length}
            </span>
            <Button
              variant="outline"
              disabled={index === job.parts.length - 1}
              onClick={() => setIndex(index + 1)}
            >
              Next
              <ChevronRight size={16} />
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
