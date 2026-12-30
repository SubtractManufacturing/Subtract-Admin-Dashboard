import { createHash } from "node:crypto";
import { toAppCalendarDateIsoString } from "~/lib/business-days";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { authorize } from "~/lib/authorization/authorize";
import { db } from "~/lib/db";
import { isPackingSlipLine } from "~/lib/packing-slip";
import {
  orders,
  jobReservations,
  orderLineItems as lines,
  parts,
  cadFileVersions as cad,
  partDrawings,
  attachments,
} from "~/lib/db/schema";
import { boardFeedback } from "./board-feedback.server";
import { assertInShop } from "./access.server";
import type { VendorActor } from "./gate.server";
import type { VendorJob, VendorJobPart, View } from "./types";
import { jobEvidence, type Transaction } from "./evidence.server";
import { deadlineLabel } from "./deadlines";

const current = {
  Pending: "Assigned",
  Waiting_For_Shop_Selection: "Assigned",
  In_Production: "In production",
  In_Inspection: "In inspection",
};
const past = {
  Shipped: "Shipped",
  Delivered: "Delivered",
  Completed: "Completed",
  Cancelled: "Cancelled",
};
type Scope = { view: View } | { orderNumber: string; packingSlip?: boolean };

function assignedStatuses(labels: typeof current | typeof past) {
  return inArray(
    orders.status,
    Object.keys(labels) as (keyof typeof current | keyof typeof past)[],
  );
}
// A pending reservation appears under Current jobs but grants no write access.
export function assignedCurrentOrders(actor: VendorActor) {
  assertInShop(actor);
  return and(
    eq(orders.vendorAccountId, actor.vendorAccountId),
    assignedStatuses(current),
  );
}
export function visibleOrders(actor: VendorActor, scope: Scope) {
  assertInShop(actor);
  const unassigned = and(
    eq(orders.status, "Waiting_For_Shop_Selection"),
    isNull(orders.vendorAccountId),
    isNull(orders.vendorId),
  );
  const reservation = sql`select 1 from ${jobReservations} where ${jobReservations.orderId} = ${orders.id}`;
  const heldByShop = sql`exists (${reservation} and ${jobReservations.vendorAccountId} = ${actor.vendorAccountId})`;
  const filters = {
    board: and(unassigned, sql`not exists (${reservation})`),
    current: or(assignedCurrentOrders(actor), and(unassigned, heldByShop)),
    past: and(
      eq(orders.vendorAccountId, actor.vendorAccountId),
      assignedStatuses(past),
    ),
  };
  return "view" in scope
    ? filters[scope.view]
    : and(
        eq(orders.orderNumber, scope.orderNumber),
        or(filters.board, filters.current, filters.past),
      );
}
export const jobAccessColumns = {
  orderNumber: orders.orderNumber,
  status: orders.status,
  vendorAccountId: orders.vendorAccountId,
  legacyVendor: sql<boolean>`${orders.vendorId} is not null`,
};
export function canAccess(
  actor: VendorActor,
  row: {
    orderNumber: string;
    status: string;
    vendorAccountId: string | null;
    legacyVendor: boolean;
  },
  download = false,
) {
  const id = row.orderNumber;
  return row.vendorAccountId
    ? authorize(actor, download ? "vendor.file.download" : "vendor.job.view", {
        type: "vendor-job",
        id,
        vendorAccountId: row.vendorAccountId,
      }).allowed
    : authorize(actor, download ? "board.download" : "board.view", {
        type: "board-post",
        id,
        open: row.status === "Waiting_For_Shop_Selection" && !row.legacyVendor,
        vendorAccountId: null,
      }).allowed;
}
export const currentCad = and(
  eq(cad.entityId, parts.id),
  eq(cad.entityType, "part"),
  eq(cad.isCurrentVersion, true),
);

/**
 * Lets an open dialog tell a revised file from an unchanged one. The inputs
 * include storage locators, so only this hash may leave the server.
 */
function previewKey(fileId: string, ...revision: (string | number | null)[]) {
  return createHash("sha256")
    .update(JSON.stringify(["vendor-preview", fileId, ...revision]))
    .digest("hex");
}

export async function loadJobs(
  actor: VendorActor,
  scope: Scope,
  client: typeof db | Transaction = db,
): Promise<VendorJob[]> {
  const rows = await client
    .select({
      ...jobAccessColumns,
      id: orders.id,
      nda: orders.ndaRequired,
      vendorPay: orders.vendorPay,
      leadTime: orders.leadTime,
      dueDate: orders.deliveryDate,
      reserved: sql<boolean>`${jobReservations.orderId} is not null`,
    })
    .from(orders)
    .leftJoin(jobReservations, eq(jobReservations.orderId, orders.id))
    .where(visibleOrders(actor, scope))
    .orderBy(desc(orders.id));
  const jobs = new Map<number, VendorJob>();
  const today = toAppCalendarDateIsoString(new Date());
  for (const row of rows) {
    if (row.status === "Archived" || !canAccess(actor, row)) continue;
    const reserved = !row.vendorAccountId && row.reserved;
    const view =
      !row.vendorAccountId && !reserved
        ? "board"
        : row.status in past
          ? "past"
          : "current";
    const dueDate = row.dueDate
      ? toAppCalendarDateIsoString(row.dueDate)
      : null;
    jobs.set(row.id, {
      orderNumber: row.orderNumber,
      nda: row.nda,
      vendorPay: row.vendorPay,
      dueDate,
      deadline:
        view === "current" && dueDate
          ? deadlineLabel(dueDate, today)
          : undefined,
      leadTime: row.leadTime,
      view,
      reserved,
      status: reserved
        ? "Pending approval"
        : view === "board"
          ? "Open"
          : { ...current, ...past }[row.status],
      quantity: 0,
      parts: [],
    });
  }
  if (!jobs.size) return [];
  const activeIds = [...jobs]
    .filter(([, job]) => job.view === "current" && !job.reserved)
    .map(([id]) => id);
  const evidence = await jobEvidence(activeIds, actor.vendorAccountId, client);
  for (const [id, progress] of evidence) {
    const job = jobs.get(id)!;
    if ("orderNumber" in scope) job.evidence = progress.evidence;
    if (job.status === "In inspection" && progress.packingSlipId) {
      job.status = "Ready for shipping";
      job.packingSlipId = progress.packingSlipId;
    }
  }
  const boardIds = [...jobs]
    .filter(([, job]) => job.view === "board")
    .map(([id]) => id);
  const feedback = await boardFeedback(actor, boardIds, client);
  for (const id of boardIds) jobs.get(id)!.feedback = feedback.get(id) ?? null;
  const items = await client
    .select({
      orderId: lines.orderId,
      lineName: lines.name,
      quantity: lines.quantity,
      partId: parts.id,
      name: parts.partName,
      material: parts.material,
      tolerance: parts.tolerance,
      finishing: parts.finishing,
      thumbnail: sql<boolean>`nullif(${parts.thumbnailUrl}, '') is not null`,
      hasCad: sql<boolean>`nullif(${parts.partFileUrl}, '') is not null or exists (select 1 from ${cad} where ${currentCad})`,
      format: sql<
        string | null
      >`substring(lower(split_part(${parts.partMeshUrl}, '?', 1)) from '\\.(glb|gltf|obj|stl)$')`,
      // Storage locators. Used only for previewKey, never returned.
      meshUrl: parts.partMeshUrl,
      fileUrl: parts.partFileUrl,
      // A subquery, because a second current row must not repeat the line.
      cadRevision: sql<
        string | null
      >`(select json_build_array(${cad.version}, ${cad.s3Key})::text from ${cad} where ${currentCad} order by ${cad.version} desc limit 1)`,
    })
    .from(lines)
    .leftJoin(
      parts,
      and(eq(lines.partId, parts.id), eq(parts.isArchived, false)),
    )
    .where(
      and(
        inArray(lines.orderId, [...jobs.keys()]),
        eq(lines.isArchived, false),
      ),
    )
    .orderBy(lines.id);
  const ids = [
    ...new Set(items.flatMap((item) => (item.partId ? [item.partId] : []))),
  ];
  const drawings = ids.length
    ? await client
        .select({
          partId: partDrawings.partId,
          id: partDrawings.attachmentId,
          version: partDrawings.version,
          key: attachments.s3Key,
          thumbnail: sql<boolean>`nullif(${attachments.thumbnailS3Key}, '') is not null`,
        })
        .from(partDrawings)
        .innerJoin(attachments, eq(attachments.id, partDrawings.attachmentId))
        .where(inArray(partDrawings.partId, ids))
        .orderBy(partDrawings.createdAt, partDrawings.attachmentId)
    : [];
  const byPart = new Map<string, VendorJobPart["files"]>();
  for (const drawing of drawings) {
    const list = byPart.get(drawing.partId) ?? [];
    list.push({
      kind: "drawing",
      id: "drawing-" + drawing.id,
      thumbnailId: drawing.thumbnail
        ? "drawing-thumbnail-" + drawing.id
        : undefined,
      previewKey: previewKey(
        "drawing-" + drawing.id,
        drawing.key,
        drawing.version,
      ),
    });
    byPart.set(drawing.partId, list);
  }
  for (const item of items) {
    const job = jobs.get(item.orderId)!;
    const { partId, format, quantity, material, tolerance, finishing } = item;
    if (
      "orderNumber" in scope &&
      scope.packingSlip &&
      !isPackingSlipLine(partId, item.lineName)
    )
      continue;
    const files: VendorJobPart["files"] = [];
    // Staff notify shops of revisions directly. Resolve the current CAD at download.
    if (partId && item.hasCad) files.push({ kind: "cad", id: "cad-" + partId });
    if (partId) files.push(...(byPart.get(partId) ?? []));
    job.quantity += quantity;
    job.parts.push({
      name: item.name?.trim() || item.lineName?.trim() || "Unnamed part",
      quantity,
      material,
      tolerance,
      finishing,
      files,
      thumbnailId: partId && item.thumbnail ? "thumbnail-" + partId : null,
      mesh:
        partId &&
        (format === "glb" ||
          format === "gltf" ||
          format === "obj" ||
          format === "stl")
          ? {
              id: "mesh-" + partId,
              format,
              // A new conversion can overwrite the mesh at the same location,
              // so the CAD it was made from counts too.
              previewKey: previewKey(
                "mesh-" + partId,
                item.meshUrl,
                item.fileUrl,
                item.cadRevision,
              ),
            }
          : null,
    });
  }
  return [...jobs.values()];
}
