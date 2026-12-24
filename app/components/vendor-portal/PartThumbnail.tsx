import { useState, type ReactNode } from "react";
import { Box, FileText, ImageOff, Maximize2 } from "lucide-react";
import type { VendorJobPart } from "~/lib/vendor-portal/types";
import type { Preview } from "./PartList";

function ThumbnailImage({
  src,
  onError,
  children,
}: {
  src: string;
  onError: () => void;
  children: ReactNode;
}) {
  const [loaded, setLoaded] = useState(false);
  return (
    <>
      <img
        src={src}
        loading="lazy"
        alt=""
        ref={(img) => {
          // A cached image can finish loading before hydration.
          if (img?.complete && img.naturalWidth > 0) setLoaded(true);
        }}
        onLoad={() => setLoaded(true)}
        onError={onError}
      />
      {loaded && children}
    </>
  );
}

export function PartThumbnail({
  part,
  base,
  index,
  preview,
  summary = false,
  drawing,
  drawingNumber,
}: {
  part: VendorJobPart;
  base: string;
  index: number;
  preview: Preview;
  summary?: boolean;
  drawing?: Extract<VendorJobPart["files"][number], { kind: "drawing" }>;
  drawingNumber?: number;
}) {
  const [failed, setFailed] = useState<string>();
  const thumbnailId = drawing ? drawing.thumbnailId : part.thumbnailId;
  const src = thumbnailId && base + thumbnailId;
  const image = src && src !== failed;
  const print =
    drawing ??
    (!part.mesh && !image
      ? part.files.find((file) => file.kind === "drawing")
      : undefined);
  if (!image && !part.mesh && !part.files.length)
    return summary ? null : (
      <span className="vp-thumb" role="img" aria-label="No preview">
        <ImageOff size={22} />
      </span>
    );
  const label = print
    ? `View drawing ${drawingNumber ?? 1} for ${part.name}`
    : part.mesh
      ? `View ${part.name} in 3D`
      : `Preview ${part.name}`;
  const Icon = print ? FileText : part.mesh || !image ? Box : Maximize2;
  const icon = !summary && (
    <span className={image ? "thumb-badge" : "thumb-fallback"} aria-hidden>
      <Icon size={image ? 14 : 26} strokeWidth={1.75} />
      {drawingNumber}
    </span>
  );
  return (
    <button
      type="button"
      className="vp-thumb"
      aria-label={`${label}, part ${index + 1}`}
      aria-haspopup="dialog"
      onClick={(event) => preview(index, event.currentTarget, print?.id)}
    >
      {image ? (
        <ThumbnailImage key={src} src={src} onError={() => setFailed(src)}>
          {icon}
        </ThumbnailImage>
      ) : summary ? (
        <span className="thumb-fallback">Part {index + 1}</span>
      ) : (
        icon
      )}
    </button>
  );
}
