import { toAppCalendarDateIsoString } from "~/lib/business-days";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { authorize } from "~/lib/authorization/authorize";
import { db } from "~/lib/db";
import {
  orders,
  orderLineItems as lines,
  parts,
  cadFileVersions as cad,
  partDrawings,
} from "~/lib/db/schema";
import type { VendorActor } from "./gate.server";
import type { VendorJob, VendorJobPart, View } from "./types";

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
type Scope = { view: View } | { orderNumber: string };

function assignedStatuses(labels: typeof current | typeof past) {
  return inArray(
    orders.status,
    Object.keys(labels) as (keyof typeof current | keyof typeof past)[],
  );
}
export function visibleOrders(actor: VendorActor, scope: Scope) {
  const board = and(
    eq(orders.status, "Waiting_For_Shop_Selection"),
    isNull(orders.vendorAccountId),
    isNull(orders.vendorId),
  );
  const assigned = eq(orders.vendorAccountId, actor.vendorAccountId);
  const filters = {
    board,
    current: and(assigned, assignedStatuses(current)),
    past: and(assigned, assignedStatuses(past)),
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

export async function loadJobs(
  actor: VendorActor,
  scope: Scope,
): Promise<VendorJob[]> {
  const rows = await db
    .select({
      ...jobAccessColumns,
      id: orders.id,
      nda: orders.ndaRequired,
      vendorPay: orders.vendorPay,
      leadTime: orders.leadTime,
      dueDate: orders.deliveryDate,
    })
    .from(orders)
    .where(visibleOrders(actor, scope))
    .orderBy(desc(orders.id));
  const jobs = new Map<number, VendorJob>();
  for (const row of rows) {
    if (row.status === "Archived" || !canAccess(actor, row)) continue;
    const view = !row.vendorAccountId
      ? "board"
      : row.status in past
        ? "past"
        : "current";
    jobs.set(row.id, {
      orderNumber: row.orderNumber,
      nda: row.nda,
      vendorPay: row.vendorPay,
      dueDate: row.dueDate ? toAppCalendarDateIsoString(row.dueDate) : null,
      leadTime: row.leadTime,
      view,
      status: view === "board" ? "Open" : { ...current, ...past }[row.status],
      quantity: 0,
      parts: [],
    });
  }
  if (!jobs.size) return [];
  const items = await db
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
    ? await db
        .select({ partId: partDrawings.partId, id: partDrawings.attachmentId })
        .from(partDrawings)
        .where(inArray(partDrawings.partId, ids))
        .orderBy(partDrawings.createdAt, partDrawings.attachmentId)
    : [];
  const byPart = new Map<string, string[]>();
  for (const drawing of drawings) {
    const list = byPart.get(drawing.partId) ?? [];
    list.push(drawing.id);
    byPart.set(drawing.partId, list);
  }
  for (const item of items) {
    const job = jobs.get(item.orderId)!;
    const { partId, format, quantity, material, tolerance, finishing } = item;
    const files: VendorJobPart["files"] = [];
    // Dev preview only. Require explicit per-revision release before vendor access.
    if (partId && item.hasCad) files.push({ kind: "cad", id: "cad-" + partId });
    for (const id of byPart.get(partId ?? "") ?? [])
      files.push({ kind: "drawing", id: "drawing-" + id });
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
          ? { id: "mesh-" + partId, format }
          : null,
    });
  }
  return [...jobs.values()];
}
