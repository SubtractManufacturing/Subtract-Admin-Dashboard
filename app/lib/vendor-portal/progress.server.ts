import { json } from "@remix-run/node";
import { and, eq } from "drizzle-orm";
import { authorize } from "~/lib/authorization/authorize";
import { getCarrier } from "~/lib/carriers";
import { db } from "~/lib/db";
import {
  orders,
  orderTrackingNumbers,
  attachments,
  orderAttachments,
} from "~/lib/db/schema";
import { createEvent } from "~/lib/events";
import { notFound, type VendorActor } from "./gate.server";
import { assignedCurrentOrders, loadJobs } from "./jobs.server";
import { jobEvidence } from "./evidence.server";
import { stageFor, complete, stages } from "./stages";
import { prepareSlip } from "./packing-slip.server";
import { loadShipTo } from "./shipping.server";
import { deleteFile, type UploadResult } from "~/lib/s3.server";
import type { VendorJob } from "./types";

class TrackingConflict extends Error {}

function shipment(form: FormData) {
  const numbers = form.getAll("trackingNumber");
  const carriers = form.getAll("carrier");
  const names = form.getAll("carrierName");
  const seen = new Set<string>();
  if (
    !numbers.length ||
    numbers.length > 25 ||
    numbers.length !== carriers.length
  )
    return { error: "Enter tracking for each package." };
  const entries = [];
  for (const [i, value] of numbers.entries()) {
    const trackingNumber = typeof value === "string" ? value.trim() : "";
    const carrier = carriers[i];
    const name = typeof names[i] === "string" ? names[i].trim() : "";
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ./_-]{0,99}$/u.test(trackingNumber))
      return {
        error: "Enter a valid tracking number for package " + (i + 1) + ".",
      };
    if (seen.has(trackingNumber.toUpperCase()))
      return { error: "Enter each tracking number only once." };
    if (
      typeof carrier !== "string" ||
      !getCarrier(carrier) ||
      (carrier === "OTHER" && (!name || name.length > 80))
    )
      return { error: "Select a carrier for package " + (i + 1) + "." };
    seen.add(trackingNumber.toUpperCase());
    entries.push({
      trackingNumber,
      carrier,
      carrierDetails: carrier === "OTHER" ? { name } : null,
    });
  }
  return { entries };
}

export async function advanceJob(
  actor: VendorActor,
  orderNumber: string,
  form: FormData,
  headers: Headers,
) {
  const fail = (error: string, status = 400) =>
    json({ error }, { status, headers });
  let slip: UploadResult | undefined;
  let preparedContents: string | undefined;
  const contents = (
    job: VendorJob,
    shipTo: Awaited<ReturnType<typeof loadShipTo>>,
  ) =>
    JSON.stringify([
      shipTo,
      job.parts.map((p) => [p.name, p.quantity, p.thumbnailId]),
    ]);
  const slipScope = { orderNumber, packingSlip: true };
  if (form.get("next") === "Ready_for_shipping") {
    const jobs = await loadJobs(actor, slipScope);
    if (
      jobs.length !== 1 ||
      jobs[0].view !== "current" ||
      jobs[0].reserved ||
      !authorize(actor, "vendor.job.advance", {
        type: "vendor-job",
        id: orderNumber,
        vendorAccountId: actor.vendorAccountId,
      }).allowed
    )
      notFound(headers);
    const job = jobs[0];
    if (
      job.status !== "In inspection" ||
      !complete(stages[2].required, job.evidence)
    )
      return fail(
        "Upload the certificate, inspection report and final photos first.",
        409,
      );
    if (!job.parts.length) return fail("This job has no parts to pack.");
    const shipTo = await loadShipTo(actor, orderNumber);
    preparedContents = contents(job, shipTo);
    try {
      slip = await prepareSlip(job, actor, shipTo);
    } catch {
      return fail(
        "Could not generate the packing slip. Your uploads are saved. Try again.",
        502,
      );
    }
  }
  let linked = false;
  try {
    const response = await db
      .transaction(async (tx) => {
        const rows = await tx
          .select({
            id: orders.id,
            status: orders.status,
            vendorAccountId: orders.vendorAccountId,
          })
          .from(orders)
          .where(
            and(
              assignedCurrentOrders(actor),
              eq(orders.orderNumber, orderNumber),
            ),
          )
          .for("update");
        const job = rows[0];
        if (
          rows.length !== 1 ||
          !job.vendorAccountId ||
          !authorize(actor, "vendor.job.advance", {
            type: "vendor-job",
            id: orderNumber,
            vendorAccountId: job.vendorAccountId,
          }).allowed
        )
          notFound(headers);

        const proof = (
          await jobEvidence([job.id], actor.vendorAccountId, tx)
        ).get(job.id);
        const stage =
          job.status === "In_Inspection" && proof?.packingSlipId
            ? stages[3]
            : stageFor(job.status);
        const next = stage?.next;
        if (!stage || !next || form.get("next") !== next)
          return fail(
            "The job stage changed. Review the current stage before continuing.",
            409,
          );
        const event = {
          entityType: "order",
          entityId: String(job.id),
          userId: actor.userId,
          eventCategory: "status" as const,
        };
        const metadata = {
          vendorAccountId: actor.vendorAccountId,
          orderNumber,
        };
        if (!complete(stage.required, proof?.evidence))
          return fail("Add the required files before continuing.");
        if (next === "Ready_for_shipping") {
          if (!slip) return fail("Generate a packing slip first.");
          const [fresh] = await loadJobs(actor, slipScope, tx);
          if (
            !fresh ||
            contents(fresh, await loadShipTo(actor, orderNumber, tx)) !==
              preparedContents
          )
            return fail(
              "The parts or shipping destination changed. Please generate the packing slip again.",
              409,
            );
          const [file] = await tx
            .insert(attachments)
            .values({
              s3Bucket: slip.bucket,
              s3Key: slip.key,
              fileName: slip.fileName,
              contentType: "application/pdf",
              fileSize: slip.size,
              source: "generated",
              documentKind: "packing_slip",
            })
            .returning({ id: attachments.id });
          await tx
            .insert(orderAttachments)
            .values({ orderId: job.id, attachmentId: file.id });
          await createEvent(
            {
              ...event,
              eventType: "vendor_packing_slip",
              title: "Ready for shipping · Packing slip generated",
              metadata: {
                ...metadata,
                attachmentId: file.id,
                evidence: proof?.evidence,
              },
            },
            tx,
          );
          return json({ success: true }, { headers });
        }
        if (
          next !== "In_Production" &&
          next !== "In_Inspection" &&
          next !== "Shipped"
        )
          notFound(headers);
        if (next === "Shipped") {
          const result = shipment(form);
          if (!result.entries) return fail(result.error);
          const entries = result.entries.map((entry) => ({
            ...entry,
            orderId: job.id,
          }));
          const saved = await tx
            .insert(orderTrackingNumbers)
            .values(entries)
            .onConflictDoNothing()
            .returning({ id: orderTrackingNumbers.id });
          if (entries.length !== saved.length) throw new TrackingConflict();
          await createEvent(
            {
              ...event,
              eventType: "tracking_numbers_added",
              title: "Vendor submitted tracking",
              metadata: { ...metadata, trackingNumbers: result.entries },
            },
            tx,
          );
        }
        await tx
          .update(orders)
          .set({ status: next, updatedAt: new Date() })
          .where(eq(orders.id, job.id));
        await createEvent(
          {
            ...event,
            eventType: "status_change",
            title: "Vendor updated order to " + next.replaceAll("_", " "),
            metadata: {
              ...metadata,
              evidence: proof?.evidence,
              previousStatus: job.status,
              newStatus: next,
            },
          },
          tx,
        );
        return json({ success: true }, { headers });
      })
      .catch((error) => {
        if (error instanceof TrackingConflict)
          return fail(
            "This job already has one of those tracking numbers.",
            409,
          );
        throw error;
      });
    linked = response.ok;
    return response;
  } finally {
    if (slip && !linked)
      await deleteFile(slip.key).catch(() =>
        console.error("Unable to clean up packing slip"),
      );
  }
}
