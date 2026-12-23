import { useState } from "react";
import { ImageOff } from "lucide-react";
import type { VendorJobPart } from "~/lib/vendor-portal/types";

export function PartThumbnail({
  part,
  base,
}: {
  part: VendorJobPart;
  base: string;
}) {
  const [failed, setFailed] = useState<string>();
  const src = part.thumbnailId && base + part.thumbnailId;
  return src && src !== failed ? (
    <img
      className="vp-thumb"
      src={src}
      width={80}
      height={80}
      loading="lazy"
      alt=""
      onError={() => setFailed(src)}
    />
  ) : (
    <span
      className="vp-thumb grid place-items-center"
      role="img"
      aria-label="No preview"
    >
      <ImageOff size={22} />
    </span>
  );
}
