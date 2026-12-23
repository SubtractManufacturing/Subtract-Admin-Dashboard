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

const Scene = lazy(() => import("./PartScene"));
export type Selection = {
  job: VendorJob;
  index: number;
  trigger: HTMLElement;
  base: string;
};
export function PartViewerDialog({
  selection,
  close,
}: {
  selection: Selection;
  close: () => void;
}) {
  const { job, trigger, base } = selection;
  const [index, setIndex] = useState(selection.index);
  const part = job.parts[index];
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
            setIndex((i) => Math.min(i + 1, job.parts.length - 1));
          if (e.key === "ArrowLeft") setIndex((i) => Math.max(i - 1, 0));
        }}
      >
        <div className="model-title" aria-live="polite">
          <DialogDescription>
            {job.orderNumber} · Part {index + 1} of {job.parts.length}
          </DialogDescription>
          <DialogTitle>{part.name}</DialogTitle>
        </div>
        <div className="model-stage">
          {part.mesh ? (
            <Suspense fallback={<p role="status">Loading 3D viewer…</p>}>
              <Scene
                key={index}
                url={base + part.mesh.id}
                format={part.mesh.format}
                material={part.material}
              />
            </Suspense>
          ) : (
            <p role="status">3D preview unavailable for this part.</p>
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
              <dd>{value ?? "Not specified"}</dd>
            </div>
          ))}
        </dl>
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
