import type { VendorJobPart } from "~/lib/vendor-portal/types";
import { PartRow } from "./PartRow";

export type Preview = (
  index: number,
  trigger: HTMLElement,
  drawingId?: string,
) => void;

export function PartList({
  parts,
  nda,
  base,
  preview,
}: {
  parts: VendorJobPart[];
  nda?: boolean;
  base: string;
  preview: Preview;
}) {
  return (
    <div className="sku-list">
      {nda && (
        <p className="sku-notes">
          <strong>NDA</strong> · Keep this work off social media.
        </p>
      )}
      <ol>
        {parts.map((part, index) => (
          <PartRow key={index} {...{ part, index, base, preview }} />
        ))}
      </ol>
    </div>
  );
}
