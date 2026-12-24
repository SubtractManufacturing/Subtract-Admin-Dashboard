import { fields, labels } from "~/lib/vendor-portal/specs";
import type { VendorJobPart } from "~/lib/vendor-portal/types";
import type { Preview } from "./PartList";
import { PartThumbnail } from "./PartThumbnail";

export function PartRow({
  part,
  index,
  base,
  preview,
}: {
  part: VendorJobPart;
  index: number;
  base: string;
  preview: Preview;
}) {
  const drawings = part.files.filter((file) => file.kind === "drawing");
  return (
    <li className="sku">
      <div className="sku-previews">
        {(part.mesh || part.thumbnailId || !drawings.length) && (
          <PartThumbnail
            part={part}
            base={base}
            index={index}
            preview={preview}
          />
        )}
        {drawings.map((drawing, i) => (
          <PartThumbnail
            key={drawing.id}
            part={part}
            base={base}
            index={index}
            preview={preview}
            drawing={drawing}
            drawingNumber={drawings.length > 1 ? i + 1 : undefined}
          />
        ))}
      </div>
      <h3 className="sku-name">
        <span>{index + 1}.</span> {part.name}
      </h3>
      <strong className="sku-count">Qty {part.quantity}</strong>
      <dl className="sku-spec">
        {fields.map((k) => (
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
    </li>
  );
}
