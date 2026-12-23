import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "~/lib/db";
import {
  orders,
  orderLineItems as lines,
  parts,
  partDrawings,
  attachments,
  cadFileVersions as cad,
} from "~/lib/db/schema";
import { isUuid } from "~/lib/organizations/types";
import { downloadFromS3 } from "~/lib/s3.server";
import {
  canAccess,
  currentCad,
  jobAccessColumns,
  visibleOrders,
} from "./jobs.server";
import { notFound, type VendorActor } from "./gate.server";

const images: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
};

// Dev only. Before external use require a release for each file and revision,
// including its name and embedded content. Never include order attachments.
export async function jobFile(
  actor: VendorActor,
  headers: Headers,
  orderNumber?: string,
  fileId?: string,
) {
  const match = /^(thumbnail|mesh|cad|drawing)-(.+)$/.exec(fileId ?? "");
  if (!match || !orderNumber || !isUuid(match[2])) notFound(headers);
  const [, kind, id] = match;
  // Read the storage locator only here, constrained by the order and live lines
  // in the same statement as the assignment check.
  const query = db
    .select({
      ...jobAccessColumns,
      key:
        kind === "drawing"
          ? attachments.s3Key
          : kind === "cad"
            ? sql<string | null>`coalesce(${cad.s3Key},${parts.partFileUrl})`
            : kind === "mesh"
              ? parts.partMeshUrl
              : parts.thumbnailUrl,
      name:
        kind === "drawing"
          ? attachments.fileName
          : kind === "cad"
            ? cad.fileName
            : sql<null>`null`,
    })
    .from(orders)
    .innerJoin(lines, eq(lines.orderId, orders.id))
    .innerJoin(parts, eq(lines.partId, parts.id));
  const scope = and(
    visibleOrders(actor, { orderNumber }),
    eq(lines.isArchived, false),
    eq(parts.isArchived, false),
  );
  const [row] =
    kind === "drawing"
      ? await query
          .innerJoin(partDrawings, eq(partDrawings.partId, parts.id))
          .innerJoin(attachments, eq(attachments.id, partDrawings.attachmentId))
          .where(and(scope, eq(attachments.id, id)))
          .limit(1)
      : await query
          .leftJoin(cad, currentCad)
          .where(and(scope, eq(parts.id, id)))
          .orderBy(desc(cad.version))
          .limit(1);
  if (!row?.key || !canAccess(actor, row, true)) notFound(headers);
  const ext =
    /\.([a-z0-9]{1,10})$/i
      .exec((row.name || row.key).split("?")[0])?.[1]
      .toLowerCase() ?? "bin";
  const image =
    kind === "thumbnail" && Object.hasOwn(images, ext) ? images[ext] : null;
  if (kind === "thumbnail" && !image) notFound(headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Type", image || "application/octet-stream");
  headers.set(
    "Content-Disposition",
    `${image ? "inline" : "attachment"}; filename="${kind}-${id}.${ext}"`,
  );
  try {
    const bytes = await downloadFromS3(row.key);
    return new Response(new Uint8Array(bytes), { headers });
  } catch (error) {
    headers.delete("Content-Disposition");
    headers.delete("Content-Type");
    const failure = error as {
      name?: string;
      $metadata?: { httpStatusCode?: number };
    };
    if (
      failure.name === "NoSuchKey" ||
      failure.name === "NotFound" ||
      failure.$metadata?.httpStatusCode === 404
    )
      notFound(headers);
    throw new Response("File unavailable", { status: 502, headers });
  }
}
