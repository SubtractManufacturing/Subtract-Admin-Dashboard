import { Download } from "lucide-react";
import type { VendorJobPart } from "~/lib/vendor-portal/types";

export function PartFiles({
  part,
  base,
}: {
  part: VendorJobPart;
  base: string;
}) {
  if (!part.files.length) return null;
  const drawings = part.files.filter((file) => file.kind === "drawing");
  return (
    <div className="sku-files">
      {part.files.map((file) => {
        const label =
          file.kind === "cad"
            ? "CAD"
            : drawings.length > 1
              ? `Drawing ${drawings.indexOf(file) + 1}`
              : "Drawing";
        return (
          <a
            key={file.id}
            download
            href={base + file.id}
            aria-label={"Download " + label + " for " + part.name}
            className="inline-flex items-center gap-1 font-semibold text-sm text-[color:var(--link)] min-h-8 hover:underline"
          >
            <Download size={15} />
            {label}
          </a>
        );
      })}
    </div>
  );
}
