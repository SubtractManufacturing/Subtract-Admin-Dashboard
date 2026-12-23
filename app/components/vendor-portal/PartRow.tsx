import { Box, Download } from "lucide-react";
import { Button } from "~/components/ui/button";
import { labels, type summarizeSpecs } from "~/lib/vendor-portal/specs";
import type { VendorJobPart } from "~/lib/vendor-portal/types";
import type { Preview } from "./PartList";
import { PartThumbnail } from "./PartThumbnail";

export function PartRow({
  part,
  index,
  base,
  varying,
  preview,
}: {
  part: VendorJobPart;
  index: number;
  base: string;
  varying: ReturnType<typeof summarizeSpecs>["varying"];
  preview: Preview;
}) {
  const drawingCount = part.files.filter(
    (file) => file.kind === "drawing",
  ).length;
  return (
    <li className="sku">
      <PartThumbnail part={part} base={base} />
      <h3 className="sku-name">
        <span>{index + 1}.</span> {part.name}
      </h3>
      <strong className="sku-count">Qty {part.quantity}</strong>
      {!!varying.length && (
        <dl className="sku-spec">
          {varying.map((k) => (
            <div key={k}>
              <dt>{labels[k]}</dt>
              <dd>
                {part[k]?.trim() || (
                  <span className="warning">Not specified</span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {!!part.files.length && (
        <div className="sku-files">
          {part.files.map((file, i) => {
            const label =
              file.kind === "cad"
                ? "CAD"
                : "Drawing" +
                  (drawingCount > 1
                    ? " " + (i + 1 - (part.files.length - drawingCount))
                    : "");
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
      )}
      {part.mesh ? (
        <Button
          type="button"
          className="sku-view"
          variant="outline"
          size="sm"
          onClick={(e) => preview(index, e.currentTarget)}
          aria-label={"View " + part.name + " in 3D"}
        >
          <Box size={17} />
          View in 3D
        </Button>
      ) : (
        <span className="sku-view">3D unavailable</span>
      )}
    </li>
  );
}
