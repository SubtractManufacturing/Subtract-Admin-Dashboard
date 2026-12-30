import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import {
  accounts,
  attachments,
  cadFileVersions,
  eventLogs,
  jobReservations,
  orderAttachments,
  orderLineItems,
  orders,
  orderTrackingNumbers,
  organizations,
  partDrawings,
  parts,
  portalAccessChanges,
  portalAccessLogs,
  portalInvitations,
  portalJobHolds,
  portalMemberships,
  portalNewUploads,
  portalNoticeOrders,
  portalOrderChanges,
  portalShipments,
  portalShop,
  vendorJobFeedback,
  vendorJobUpdates,
} from "~/lib/db/schema";

type Grant = {
  table: PgTable;
  select?: AnyPgColumn[];
  /** Whole table: Drizzle names every column. Policies limit the values. */
  insert?: true;
  update?: AnyPgColumn[];
  /** Name of the sequence behind a serial id that the role inserts. */
  sequence?: string;
};

/**
 * Everything the restricted portal role may hold on tables. Policies choose
 * rows and these choose columns. Drizzle cannot declare grants, so a developer
 * applies them (docs/portal-database.md). Leave out staff notes, customer
 * details, pricing and staff identities.
 */
export const portalGrants: Grant[] = [
  {
    table: accounts,
    select: [
      accounts.id,
      accounts.organizationId,
      accounts.type,
      accounts.isArchived,
    ],
  },
  {
    table: organizations,
    select: [organizations.id, organizations.name, organizations.isArchived],
  },
  {
    table: orders,
    select: [
      orders.id,
      orders.orderNumber,
      orders.status,
      orders.vendorId,
      orders.vendorAccountId,
      orders.vendorPay,
      orders.deliveryDate,
      orders.leadTime,
      orders.ndaRequired,
    ],
    update: [orders.status, orders.updatedAt],
  },
  {
    table: orderLineItems,
    select: [
      orderLineItems.id,
      orderLineItems.orderId,
      orderLineItems.partId,
      orderLineItems.name,
      orderLineItems.quantity,
      orderLineItems.isArchived,
    ],
  },
  {
    table: parts,
    select: [
      parts.id,
      parts.partName,
      parts.material,
      parts.tolerance,
      parts.finishing,
      parts.thumbnailUrl,
      parts.partFileUrl,
      parts.partMeshUrl,
      parts.isArchived,
    ],
  },
  {
    table: cadFileVersions,
    select: [
      cadFileVersions.entityType,
      cadFileVersions.entityId,
      cadFileVersions.version,
      cadFileVersions.isCurrentVersion,
      cadFileVersions.s3Key,
      cadFileVersions.fileName,
    ],
  },
  {
    table: partDrawings,
    select: [
      partDrawings.partId,
      partDrawings.attachmentId,
      partDrawings.version,
      partDrawings.createdAt,
    ],
  },
  {
    table: attachments,
    select: [
      attachments.id,
      attachments.s3Key,
      attachments.fileName,
      attachments.contentType,
      attachments.thumbnailS3Key,
      attachments.source,
      attachments.documentKind,
      attachments.isProtected,
      attachments.createdAt,
    ],
    insert: true,
  },
  {
    table: orderAttachments,
    select: [orderAttachments.orderId, orderAttachments.attachmentId],
    insert: true,
  },
  {
    table: eventLogs,
    select: [
      eventLogs.id,
      eventLogs.entityType,
      eventLogs.entityId,
      eventLogs.eventType,
      eventLogs.metadata,
      eventLogs.createdAt,
    ],
    insert: true,
  },
  {
    table: orderTrackingNumbers,
    select: [
      orderTrackingNumbers.id,
      orderTrackingNumbers.orderId,
      orderTrackingNumbers.trackingNumber,
      orderTrackingNumbers.carrier,
      orderTrackingNumbers.carrierDetails,
    ],
    insert: true,
    sequence: "order_tracking_numbers_id_seq",
  },
  {
    table: jobReservations,
    select: [
      jobReservations.id,
      jobReservations.orderId,
      jobReservations.vendorAccountId,
      jobReservations.createdAt,
    ],
    insert: true,
  },
  {
    table: vendorJobUpdates,
    select: [
      vendorJobUpdates.id,
      vendorJobUpdates.orderId,
      vendorJobUpdates.vendorAccountId,
      vendorJobUpdates.kind,
      vendorJobUpdates.message,
      vendorJobUpdates.reply,
      vendorJobUpdates.repliedAt,
      vendorJobUpdates.vendorReadAt,
      vendorJobUpdates.createdAt,
    ],
    insert: true,
    update: [
      vendorJobUpdates.vendorReadAt,
      vendorJobUpdates.vendorReadBy,
      vendorJobUpdates.vendorReadByPortalUser,
    ],
  },
  {
    table: vendorJobFeedback,
    select: [
      vendorJobFeedback.id,
      vendorJobFeedback.orderId,
      vendorJobFeedback.vendorAccountId,
      vendorJobFeedback.reasons,
      vendorJobFeedback.comment,
      vendorJobFeedback.targetPay,
      vendorJobFeedback.targetLeadTime,
      vendorJobFeedback.notInterested,
      vendorJobFeedback.createdAt,
    ],
    insert: true,
    sequence: "vendor_job_feedback_id_seq",
  },
  { table: portalAccessLogs, insert: true },
];

/** Views the role may read in full. */
export const portalViews = [
  portalShop,
  portalJobHolds,
  portalNewUploads,
  portalNoticeOrders,
  portalOrderChanges,
  portalShipments,
];

/** Who may use the portal. The restricted role may not touch these directly. */
export const portalIdentityTables: PgTable[] = [
  portalMemberships,
  portalInvitations,
  portalAccessChanges,
];
