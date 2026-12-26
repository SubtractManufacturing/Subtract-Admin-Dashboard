import { changeAccountFile } from "./organizations/files.server"
import { isUuid } from "./organizations/types"
import { db } from "./db/index.js"
import { attachments, cadFileVersions, developerSettings, parts, quoteParts, customerAttachments as legacyCustomerAttachments, vendorAttachments as legacyVendorAttachments, orderAttachments, quoteAttachments, organizationAttachments, partDrawings, partModels, quotePartDrawings, sentEmailAttachments } from "./db/schema.js"
import { eq, and, desc, sql } from 'drizzle-orm'
import type { Attachment, NewAttachment } from "./db/schema.js"
import { createEvent } from "./events.js"
import { deleteFile, encodeS3KeyForUrl, extractS3Key } from "./s3.server.js"

export type { Attachment }

export type AttachmentEventContext = {
  userId?: string
  userEmail?: string
  skipEventLogging?: boolean  // Skip event logging for automated operations like PDF generation
  canDeleteProtected?: boolean
}

export async function createAttachment(attachmentData: NewAttachment, eventContext?: AttachmentEventContext): Promise<Attachment> {
  try {
    const result = await db
      .insert(attachments)
      .values(attachmentData)
      .returning()

    const attachment = result[0]

    // Log event (unless skipped for automated operations)
    if (!eventContext?.skipEventLogging) {
      await createEvent({
        entityType: "attachment",
        entityId: attachment.id,
        eventType: "attachment_created",
        eventCategory: "document",
        title: "Attachment Created",
        description: `Created attachment: ${attachment.fileName}`,
        metadata: {
          fileName: attachment.fileName,
          contentType: attachment.contentType,
          fileSize: attachment.fileSize
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail
      })
    }

    return attachment
  } catch (error) {
    throw new Error(`Failed to create attachment: ${error}`)
  }
}

export async function getAttachment(id: string): Promise<Attachment | null> {
  if (!isUuid(id)) return null
  try {
    const result = await db
      .select()
      .from(attachments)
      .where(eq(attachments.id, id))
      .limit(1)

    return result[0] || null
  } catch (error) {
    throw new Error(`Failed to get attachment: ${error}`)
  }
}

export async function deleteAttachment(id: string, eventContext?: AttachmentEventContext): Promise<void> {
  try {
    // Get attachment details before deletion
    const attachment = await getAttachment(id)
    if (attachment?.isProtected && !eventContext?.canDeleteProtected) {
      throw new Error("Admin or Dev role required to delete this protected attachment")
    }

    await db
      .delete(attachments)
      .where(eq(attachments.id, id))

    // Log event if attachment existed
    if (attachment) {
      await createEvent({
        entityType: "attachment",
        entityId: id,
        eventType: "attachment_deleted",
        eventCategory: "document",
        title: "Attachment Deleted",
        description: `Deleted attachment: ${attachment.fileName}`,
        metadata: {
          fileName: attachment.fileName,
          contentType: attachment.contentType,
          s3Key: attachment.s3Key
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail
      })
    }
  } catch (error) {
    throw new Error(`Failed to delete attachment: ${error}`)
  }
}

export async function getAttachmentByS3Key(s3Key: string): Promise<Attachment | null> {
  try {
    const result = await db
      .select()
      .from(attachments)
      .where(eq(attachments.s3Key, s3Key))
      .limit(1)

    return result[0] || null
  } catch (error) {
    throw new Error(`Failed to get attachment by S3 key: ${error}`)
  }
}

export async function deleteAttachmentByS3Key(s3Key: string, eventContext?: AttachmentEventContext): Promise<void> {
  try {
    // Get attachment details before deletion
    const attachment = await getAttachmentByS3Key(s3Key)
    if (attachment?.isProtected && !eventContext?.canDeleteProtected) {
      throw new Error("Admin or Dev role required to delete this protected attachment")
    }

    await db
      .delete(attachments)
      .where(eq(attachments.s3Key, s3Key))

    // Log event if attachment existed
    if (attachment) {
      await createEvent({
        entityType: "attachment",
        entityId: attachment.id,
        eventType: "attachment_deleted",
        eventCategory: "document",
        title: "Attachment Deleted by S3 Key",
        description: `Deleted attachment: ${attachment.fileName}`,
        metadata: {
          fileName: attachment.fileName,
          contentType: attachment.contentType,
          s3Key: attachment.s3Key
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail
      })
    }
  } catch (error) {
    throw new Error(`Failed to delete attachment by S3 key: ${error}`)
  }
}

/**
 * Whether any row still points at a stored file, whatever form it is stored in.
 * Quotes, their orders and copies can share one object, so ask this after the
 * row that gave the file up is gone, and before deleting the object.
 */
export async function isStoredFileReferenced(urlOrKey: string): Promise<boolean> {
  const key = extractS3Key(urlOrKey)
  const urlKey = encodeS3KeyForUrl(key)
  const rows = await db.execute<{ value: string }>(sql`
    select value from (
      select ${attachments.s3Key} as value from ${attachments}
      union all select ${attachments.thumbnailS3Key} from ${attachments}
      union all select ${parts.partFileUrl} from ${parts}
      union all select ${parts.partMeshUrl} from ${parts}
      union all select ${parts.thumbnailUrl} from ${parts}
      union all select ${quoteParts.partFileUrl} from ${quoteParts}
      union all select ${quoteParts.partMeshUrl} from ${quoteParts}
      union all select ${quoteParts.thumbnailUrl} from ${quoteParts}
      union all select ${cadFileVersions.s3Key} from ${cadFileVersions}
      union all select ${developerSettings.value} from ${developerSettings}
    ) as stored
    where position(${key} in value) > 0 or position(${urlKey} in value) > 0
  `)
  return [...rows].some((row) => extractS3Key(row.value) === key)
}

/**
 * Deletes a stored file unless another row still uses it. Call it after the
 * database has accepted the change that gave the file up. A failure only leaves
 * an unused object behind, so it is logged and never thrown.
 */
export async function deleteUnreferencedFile(urlOrKey: string | null | undefined): Promise<void> {
  if (!urlOrKey) return
  try {
    if (await isStoredFileReferenced(urlOrKey)) return
    await deleteFile(extractS3Key(urlOrKey))
  } catch (error) {
    console.error(`Failed to delete stored file ${urlOrKey}:`, error)
  }
}

/** Whether an Order, Quote, Part, Organization, email or pre-merge record still lists the attachment. */
export async function isAttachmentLinked(attachmentId: string): Promise<boolean> {
  const links = [
    orderAttachments, quoteAttachments, organizationAttachments, partDrawings, quotePartDrawings,
    partModels, sentEmailAttachments, legacyCustomerAttachments, legacyVendorAttachments,
  ]
  for (const link of links) {
    const [row] = await db
      .select({ id: link.attachmentId })
      .from(link)
      .where(eq(link.attachmentId, attachmentId))
      .limit(1)
    if (row) return true
  }
  return false
}

/**
 * Deletes an attachment and its stored files once nothing lists it any more.
 * Call it after removing the one link the user asked to remove. Returns whether
 * the attachment was deleted.
 */
export async function deleteAttachmentIfUnlinked(attachmentId: string, eventContext?: AttachmentEventContext): Promise<boolean> {
  if (await isAttachmentLinked(attachmentId)) return false
  const attachment = await getAttachment(attachmentId)
  if (!attachment) return false
  await deleteAttachment(attachmentId, eventContext)
  await deleteUnreferencedFile(attachment.s3Key)
  await deleteUnreferencedFile(attachment.thumbnailS3Key)
  return true
}

/**
 * Drops a file that a part or quote part just gave up, with the attachment row
 * recorded for it, if any. Whatever is still in use elsewhere stays.
 */
export async function discardStoredFile(urlOrKey: string | null | undefined, eventContext?: AttachmentEventContext): Promise<void> {
  if (!urlOrKey) return
  try {
    const attachment = await getAttachmentByS3Key(extractS3Key(urlOrKey))
    if (attachment) await deleteAttachmentIfUnlinked(attachment.id, eventContext)
    else await deleteUnreferencedFile(urlOrKey)
  } catch (error) {
    console.error(`Failed to discard stored file ${urlOrKey}:`, error)
  }
}

export async function linkAttachmentToOrder(orderId: number, attachmentId: string, eventContext?: AttachmentEventContext): Promise<void> {
  try {
    await db
      .insert(orderAttachments)
      .values({
        orderId,
        attachmentId,
      })

    // Log event
    await createEvent({
      entityType: "order",
      entityId: orderId.toString(),
      eventType: "attachment_linked",
      eventCategory: "document",
      title: "Attachment Linked to Order",
      description: `Linked attachment to order`,
      metadata: {
        attachmentId
      },
      userId: eventContext?.userId,
      userEmail: eventContext?.userEmail
    })
  } catch (error) {
    throw new Error(`Failed to link attachment to order: ${error}`)
  }
}

export async function unlinkAttachmentFromOrder(orderId: number, attachmentId: string, eventContext?: AttachmentEventContext): Promise<void> {
  try {
    await db
      .delete(orderAttachments)
      .where(
        and(
          eq(orderAttachments.orderId, orderId),
          eq(orderAttachments.attachmentId, attachmentId)
        )
      )

    // Log event
    await createEvent({
      entityType: "order",
      entityId: orderId.toString(),
      eventType: "attachment_unlinked",
      eventCategory: "document",
      title: "Attachment Unlinked from Order",
      description: `Unlinked attachment from order`,
      metadata: {
        attachmentId
      },
      userId: eventContext?.userId,
      userEmail: eventContext?.userEmail
    })
  } catch (error) {
    throw new Error(`Failed to unlink attachment from order: ${error}`)
  }
}

export async function getOrderAttachments(orderId: number): Promise<Attachment[]> {
  try {
    const result = await db
      .select({
        attachment: attachments,
      })
      .from(orderAttachments)
      .innerJoin(attachments, eq(orderAttachments.attachmentId, attachments.id))
      .where(eq(orderAttachments.orderId, orderId))

    return result.map(row => row.attachment)
  } catch (error) {
    console.error('Error fetching order attachments:', error)
    return []
  }
}

// Organization attachment functions (ADR-0013). Files belong to the
// Organization whichever role it acts in; events are logged on the account
// whose page the change was made from.
export type AttachmentOwner = {
  /** The account whose page the change came from. */
  id: string
  type: "customer" | "vendor"
  organizationId: string
}

export async function linkAttachmentToAccount(owner: AttachmentOwner, attachmentId: string, eventContext?: AttachmentEventContext): Promise<void> {
  try {
    await db.transaction(async tx => {
      await changeAccountFile(tx, owner, attachmentId, "link", eventContext?.userId)
      const label = owner.type === "customer" ? "Customer" : "Vendor"
      await createEvent({
        entityType: owner.type,
        entityId: owner.id,
        eventType: "attachment_linked",
        eventCategory: "document",
        title: `Attachment Linked to ${label}`,
        description: `Linked attachment to ${owner.type}`,
        metadata: {
          attachmentId,
          organizationId: owner.organizationId,
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail
      }, tx)
    })
  } catch (error) {
    throw new Error(`Failed to link attachment to ${owner.type}: ${error}`)
  }
}

export async function unlinkAttachmentFromAccount(owner: AttachmentOwner, attachmentId: string, eventContext?: AttachmentEventContext): Promise<void> {
  try {
    await db.transaction(async tx => {
      await changeAccountFile(tx, owner, attachmentId, "unlink", eventContext?.userId)
      const label = owner.type === "customer" ? "Customer" : "Vendor"
      await createEvent({
        entityType: owner.type,
        entityId: owner.id,
        eventType: "attachment_unlinked",
        eventCategory: "document",
        title: `Attachment Unlinked from ${label}`,
        description: `Unlinked attachment from ${owner.type}`,
        metadata: {
          attachmentId,
          organizationId: owner.organizationId,
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail
      }, tx)
    })
  } catch (error) {
    throw new Error(`Failed to unlink attachment from ${owner.type}: ${error}`)
  }
}

/**
 * ADR-0013 deployment 1: the legacy `customer_attachments` and
 * `vendor_attachments` tables are a read-only reference copy whose foreign
 * keys still point at `attachments`. A file they reference cannot be deleted
 * until deployment 2 drops them, so removing it from an Organization only
 * unlinks it; the file and its row stay.
 */
export async function isReferencedByLegacyLinks(attachmentId: string): Promise<boolean> {
  const [customerLink] = await db
    .select({ id: legacyCustomerAttachments.attachmentId })
    .from(legacyCustomerAttachments)
    .where(eq(legacyCustomerAttachments.attachmentId, attachmentId))
    .limit(1)
  if (customerLink) return true
  const [vendorLink] = await db
    .select({ id: legacyVendorAttachments.attachmentId })
    .from(legacyVendorAttachments)
    .where(eq(legacyVendorAttachments.attachmentId, attachmentId))
    .limit(1)
  return Boolean(vendorLink)
}

export async function getOrganizationAttachments(organizationId: string): Promise<Attachment[]> {
  try {
    const result = await db
      .select({
        attachment: attachments,
      })
      .from(organizationAttachments)
      .innerJoin(attachments, eq(organizationAttachments.attachmentId, attachments.id))
      .where(eq(organizationAttachments.organizationId, organizationId))
      .orderBy(desc(organizationAttachments.createdAt))

    return result.map(row => row.attachment)
  } catch (error) {
    console.error('Error fetching organization attachments:', error)
    return []
  }
}

// Part attachment functions (for 3D models)
export async function linkAttachmentToPart(partId: string, attachmentId: string): Promise<void> {
  try {
    await db
      .insert(partModels)
      .values({
        partId,
        attachmentId,
        version: 1,
      })
  } catch (error) {
    throw new Error(`Failed to link attachment to part: ${error}`)
  }
}

export async function authorizeAttachmentDeletion(input: {
  attachmentId: string
  eventContext?: AttachmentEventContext
} & (
  | { entityType: "order" | "quote"; entityId: number }
  | { entityType: "organization"; entityId: string }
)): Promise<Attachment | null> {
  const rows =
    input.entityType === "order"
      ? await db
          .select({ attachment: attachments })
          .from(orderAttachments)
          .innerJoin(attachments, eq(orderAttachments.attachmentId, attachments.id))
          .where(and(eq(orderAttachments.orderId, input.entityId), eq(orderAttachments.attachmentId, input.attachmentId)))
          .limit(1)
      : input.entityType === "quote"
        ? await db
            .select({ attachment: attachments })
            .from(quoteAttachments)
            .innerJoin(attachments, eq(quoteAttachments.attachmentId, attachments.id))
            .where(and(eq(quoteAttachments.quoteId, input.entityId), eq(quoteAttachments.attachmentId, input.attachmentId)))
            .limit(1)
        : await db
            .select({ attachment: attachments })
            .from(organizationAttachments)
            .innerJoin(attachments, eq(organizationAttachments.attachmentId, attachments.id))
            .where(
              and(
                eq(organizationAttachments.organizationId, String(input.entityId)),
                eq(organizationAttachments.attachmentId, input.attachmentId),
              ),
            )
            .limit(1)
  const row = rows[0]
  if (!row) return null
  if (row.attachment.isProtected && !input.eventContext?.canDeleteProtected) {
    throw new Error("Admin or Dev role required to delete this protected attachment")
  }
  return row.attachment
}
