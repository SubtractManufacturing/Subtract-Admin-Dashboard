import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { PackingSlipPdfTemplate } from "~/components/orders/PackingSlipPdfTemplate";
import type { ShippingDestination } from "~/lib/document-addresses";
import { generatePdf } from "~/lib/pdf-generator.server";
import { uploadFile } from "~/lib/s3.server";
import { readJobFile } from "./files.server";
import type { VendorActor } from "./gate.server";
import type { VendorJob } from "./types";

async function slipContents(
  job: VendorJob,
  actor: VendorActor,
  shipTo: ShippingDestination | null,
) {
  const logo = await readFile(
    join(process.cwd(), "public", "subtract-logo.png"),
  );
  const thumbnails = new Map<string, string>();
  const ids = [
    ...new Set(
      job.parts.flatMap((p) => (p.thumbnailId ? [p.thumbnailId] : [])),
    ),
  ];
  // Embed only images available through this shop's file endpoint. Missing
  // previews use the template's empty image cell and don't block shipment.
  for (let i = 0; i < ids.length; i += 4) {
    await Promise.all(
      ids.slice(i, i + 4).map(async (id) => {
        try {
          const file = await readJobFile(
            actor,
            new Headers(),
            job.orderNumber,
            id,
          );
          if (file.isThumbnail && file.mime?.startsWith("image/")) {
            thumbnails.set(
              id,
              `data:${file.mime};base64,${file.bytes.toString("base64")}`,
            );
          }
        } catch (error) {
          if (!(error instanceof Response)) throw error;
        }
      }),
    );
  }

  // Share the staff layout without passing a staff order or its private fields.
  return renderToStaticMarkup(
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <title>{"Packing slip " + job.orderNumber}</title>
      </head>
      <body>
        <PackingSlipPdfTemplate
          order={{ orderNumber: job.orderNumber, poNumber: null }}
          shipTo={shipTo}
          logoSrc={"data:image/png;base64," + logo.toString("base64")}
          items={job.parts.map(({ name, quantity, thumbnailId }) => ({
            name,
            quantity,
            thumbnailUrl: thumbnailId ? thumbnails.get(thumbnailId) : null,
          }))}
        />
      </body>
    </html>,
  );
}

export async function prepareSlip(
  job: VendorJob,
  actor: VendorActor,
  shipTo: ShippingDestination | null,
) {
  const fileName =
    "Packing-slip-" + job.orderNumber.replace(/[^a-zA-Z0-9_-]/g, "-") + ".pdf";
  const buffer = await generatePdf({
    html: "<!DOCTYPE html>" + (await slipContents(job, actor, shipTo)),
    filename: fileName,
  });
  return uploadFile({
    key: "vendor-uploads/slips/" + crypto.randomUUID() + ".pdf",
    buffer,
    fileName,
    contentType: "application/pdf",
  });
}
