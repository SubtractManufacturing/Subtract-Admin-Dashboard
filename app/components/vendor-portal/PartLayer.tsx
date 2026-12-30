import { lazy, memo, Suspense } from "react";
import type { MeshFormat, VendorJobPart } from "~/lib/vendor-portal/types";
import { DrawingPreview } from "./DrawingPreview";

const Scene = lazy(() => import("./PartScene"));

const MAX_LAYERS = 3;
// Browsers limit how many WebGL contexts a page may hold.
const MAX_MODELS = 2;

export type Layer = {
  /** Changes whenever the file or its contents do. */
  id: string;
  kind: "drawing" | "model" | "image";
  url?: string;
  name: string;
  format?: MeshFormat;
  material?: string | null;
};
/** A layer that has been opened, most recent first. */
export type Visit = {
  id: string;
  failed?: boolean;
  /** Size when it was last shown. Holding it avoids redraws while hidden. */
  size?: { width: number; height: number };
};

type DrawingFile = Extract<VendorJobPart["files"][number], { kind: "drawing" }>;

/** The given drawing, or the part's 3D model or image without one. */
export function partLayer(
  { name, mesh, material, thumbnailId }: VendorJobPart,
  base: string,
  drawing?: DrawingFile,
): Layer {
  if (drawing) {
    const url = base + drawing.id + "?view=1";
    const id = ["drawing", url, drawing.previewKey].join(" ");
    return { id, kind: "drawing", url, name };
  }
  if (mesh) {
    const url = base + mesh.id;
    const id = ["model", url, mesh.format, mesh.previewKey].join(" ");
    return { id, kind: "model", url, name, format: mesh.format, material };
  }
  const url = thumbnailId ? base + thumbnailId : undefined;
  return { id: ["image", url].join(" "), kind: "image", url, name };
}
export function jobLayers(parts: VendorJobPart[], base: string) {
  const layers = new Map<string, Layer>();
  const add = (layer: Layer) => layers.set(layer.id, layer);
  for (const part of parts) {
    add(partLayer(part, base));
    for (const file of part.files)
      if (file.kind === "drawing") add(partLayer(part, base, file));
  }
  return layers;
}

/**
 * Keeps the shown layer and the ones opened just before it. Layers that failed
 * are dropped once hidden, so opening them again retries.
 */
export function keepRecent(
  visits: Visit[],
  shown: string | undefined,
  layers: Map<string, Layer>,
) {
  let models = 0;
  const next = !shown
    ? []
    : [
        visits.find((visit) => visit.id === shown) ?? { id: shown },
        ...visits.filter((visit) => visit.id !== shown && !visit.failed),
      ]
        .filter(({ id }) => {
          const layer = layers.get(id);
          return layer && (layer.kind !== "model" || ++models <= MAX_MODELS);
        })
        .slice(0, MAX_LAYERS);
  const same =
    next.length === visits.length && next.every((v, i) => v === visits[i]);
  return same ? visits : next;
}

/** Memoised so switching views does no work in the layers already open. */
export const PartLayer = memo(function PartLayer({
  id,
  kind,
  url,
  name,
  format,
  material = null,
  onError,
}: Layer & { onError: (id: string) => void }) {
  const failed = () => onError(id);
  if (url && kind === "drawing")
    return <DrawingPreview url={url} name={name} onError={failed} />;
  if (url && format)
    return (
      <Suspense fallback={<p role="status">Loading 3D viewer…</p>}>
        <Scene url={url} format={format} material={material} onError={failed} />
      </Suspense>
    );
  return (
    <>
      {url && (
        <img
          className="absolute inset-0 h-full w-full object-contain p-12"
          src={url}
          alt={name}
          onError={(event) => {
            event.currentTarget.hidden = true;
            failed();
          }}
        />
      )}
      <p className="absolute bottom-0" role="status">
        3D preview unavailable for this part.
      </p>
    </>
  );
});
