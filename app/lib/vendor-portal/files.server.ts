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
import { inShop } from "./access.server";
import { notFound, type VendorActor } from "./gate.server";
import {
  fileDetail,
  logPortalAccess,
  type PortalFileContext,
} from "./access-audit.server";

const images: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
};

const cadKey = sql<string | null>`coalesce(${cad.s3Key},${parts.partFileUrl})`;

/**
 * Names one exact stored object. A revision keeps its file id but changes this.
 * Holds a storage key, so compare it on the server and never log or return it.
 */
export function fileIdentity(
  id: string,
  key: string | null,
  version?: number | null,
) {
  return JSON.stringify([id, key, version ?? null]);
}

function liveFiles(actor: VendorActor, orderNumber: string) {
  return and(
    visibleOrders(actor, { orderNumber }),
    eq(lines.isArchived, false),
    eq(parts.isArchived, false),
  );
}

/**
 * Every part file {@link readJobFile} would serve for this job right now, by
 * identity. Two queries however many parts there are. Run inside inShop.
 */
export async function currentFiles(actor: VendorActor, orderNumber: string) {
  const files = new Set<string>();
  const seen = new Set<string>();
  const partRows = await db
    .select({
      ...jobAccessColumns,
      id: parts.id,
      version: cad.version,
      cad: cadKey,
      mesh: parts.partMeshUrl,
      thumbnail: parts.thumbnailUrl,
    })
    .from(orders)
    .innerJoin(lines, eq(lines.orderId, orders.id))
    .innerJoin(parts, eq(lines.partId, parts.id))
    .leftJoin(cad, currentCad)
    .where(liveFiles(actor, orderNumber))
    .orderBy(desc(cad.version));
  for (const row of partRows) {
    // A part can be on several lines. The newest CAD comes first.
    if (seen.has(row.id) || !canAccess(actor, row, true)) continue;
    seen.add(row.id);
    files.add(fileIdentity("cad-" + row.id, row.cad, row.version));
    files.add(fileIdentity("mesh-" + row.id, row.mesh));
    files.add(fileIdentity("thumbnail-" + row.id, row.thumbnail));
  }
  const drawings = await db
    .select({
      ...jobAccessColumns,
      id: attachments.id,
      version: partDrawings.version,
      key: attachments.s3Key,
    })
    .from(orders)
    .innerJoin(lines, eq(lines.orderId, orders.id))
    .innerJoin(parts, eq(lines.partId, parts.id))
    .innerJoin(partDrawings, eq(partDrawings.partId, parts.id))
    .innerJoin(attachments, eq(attachments.id, partDrawings.attachmentId))
    .where(liveFiles(actor, orderNumber));
  for (const row of drawings)
    if (canAccess(actor, row, true))
      files.add(fileIdentity("drawing-" + row.id, row.key, row.version));
  return files;
}

// Also used internally by the packet and packing slip builders.
export async function readJobFile(
  actor: VendorActor,
  headers: Headers,
  orderNumber?: string,
  fileId?: string,
) {
  const match = /^(thumbnail|mesh|cad|drawing-thumbnail|drawing)-(.+)$/.exec(
    fileId ?? "",
  );
  if (!match || !orderNumber || !isUuid(match[2])) notFound(headers);
  const [, kind, id] = match;
  const isDrawing = kind === "drawing" || kind === "drawing-thumbnail";
  const isThumbnail = kind === "thumbnail" || kind === "drawing-thumbnail";
  // Read the storage locator only here, constrained by the order and live lines
  // in the same statement as the assignment check. Runs again before sending.
  const locate = async () => {
    const query = db
      .select({
        ...jobAccessColumns,
        version: isDrawing
          ? partDrawings.version
          : kind === "cad"
            ? cad.version
            : sql<null>`null`,
        key: isDrawing
          ? isThumbnail
            ? attachments.thumbnailS3Key
            : attachments.s3Key
          : kind === "cad"
            ? cadKey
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
    const scope = liveFiles(actor, orderNumber);
    const [row] = isDrawing
      ? await query
          .innerJoin(partDrawings, eq(partDrawings.partId, parts.id))
          .innerJoin(attachments, eq(attachments.id, partDrawings.attachmentId))
          .where(and(scope, eq(attachments.id, id)))
          .orderBy(desc(partDrawings.version))
          .limit(1)
      : await query
          .leftJoin(cad, currentCad)
          .where(and(scope, eq(parts.id, id)))
          .orderBy(desc(cad.version))
          .limit(1);
    if (!row?.key || !canAccess(actor, row, true)) notFound(headers);
    return {
      ...row,
      key: row.key,
      identity: fileIdentity(`${kind}-${id}`, row.key, row.version),
    };
  };
  const row = await inShop(actor, locate);
  const ext =
    /\.([a-z0-9]{1,10})$/i
      .exec((row.name || row.key).split("?")[0])?.[1]
      .toLowerCase() ?? "bin";
  const image = Object.hasOwn(images, ext) ? images[ext] : null;
  if (isThumbnail && !image) notFound(headers);
  const mime =
    isThumbnail || isDrawing
      ? (image ?? (ext === "pdf" ? "application/pdf" : null))
      : null;
  return {
    kind,
    id,
    ext,
    detail: fileDetail(
      `${kind}-${id}`,
      row.name || `${kind}-${id}.${ext}`,
      row.version,
    ),
    mime,
    isThumbnail,
    identity: row.identity,
    bytes: await readBytes(row.key, headers),
    /** Run inside inShop. Refuses if this exact file was withdrawn or revised. */
    confirm: async () => {
      if ((await locate()).identity !== row.identity) notFound(headers);
    },
  };
}

export async function readBytes(key: string, headers: Headers) {
  try {
    return await downloadFromS3(key);
  } catch (error) {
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

export async function jobFile(
  context: PortalFileContext,
  orderNumber: string,
  fileId: string,
  view: boolean,
) {
  const { actor, headers } = context;
  const { kind, id, ext, mime, isThumbnail, bytes, detail, confirm } =
    await readJobFile(actor, headers, orderNumber, fileId);
  if (isThumbnail) {
    await inShop(actor, confirm);
  } else {
    const preview = kind === "mesh" || (kind === "drawing" && view);
    await logPortalAccess(
      context,
      orderNumber,
      preview ? "preview" : "download",
      [detail],
      confirm,
    );
  }
  // Only now, so a refusal never describes the file.
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Type", mime ?? "application/octet-stream");
  headers.set(
    "Content-Disposition",
    `${isThumbnail ? "inline" : "attachment"}; filename="${kind}-${id}.${ext}"`,
  );
  return new Response(new Uint8Array(bytes), { headers });
}
