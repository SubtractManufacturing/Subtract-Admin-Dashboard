/**
 * CAD File Version Management
 * Handles version history for CAD files on parts and quote parts
 *
 * Note: Mesh files are NOT versioned - only stored on parent entity.
 * When CAD version changes, mesh is deleted and regenerated.
 */

import { db } from "./db";
import { cadFileVersions, parts, quoteParts, quotes, type CadFileVersion } from "./db/schema";
import { eq, and, desc, sql } from "drizzle-orm";
import { deleteUnreferencedFile } from "./attachments";
import { createEvent } from "./events";
import { ACCEPTED_QUOTE_ERROR, isQuoteAccepted } from "./quote-detail/acceptance";

export type CadEntityType = "quote_part" | "part";

export interface CreateCadVersionInput {
  s3Key: string;
  fileName: string;
  fileSize: number;
  contentType: string;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Runs a change of one entity's version list after any other such change has finished. */
function changeVersions<T>(
  entityType: string,
  entityId: string,
  change: (tx: Tx) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`cad-versions:${entityType}:${entityId}`}))`
    );
    return change(tx);
  });
}

/**
 * Puts a new current version on its part in the same transaction, so the part
 * always has the file its history calls current. Accepting a quote locks it too:
 * the order gets either this file or none of the change, and "pending" keeps the
 * quote from being accepted before the mesh is remade.
 */
async function putOnPart(tx: Tx, entityType: string, partId: string, s3Key: string): Promise<void> {
  if (entityType === "part") {
    await tx
      .update(parts)
      .set({ partFileUrl: s3Key, meshConversionStatus: "pending", updatedAt: new Date() })
      .where(eq(parts.id, partId));
    return;
  }
  const [quote] = await tx
    .select({ status: quotes.status, convertedToOrderId: quotes.convertedToOrderId })
    .from(quotes)
    .innerJoin(quoteParts, eq(quoteParts.quoteId, quotes.id))
    .where(eq(quoteParts.id, partId))
    .for("update", { of: quotes });
  if (quote && isQuoteAccepted(quote)) throw new Error(ACCEPTED_QUOTE_ERROR);
  await tx
    .update(quoteParts)
    .set({ partFileUrl: s3Key, conversionStatus: "pending", updatedAt: new Date() })
    .where(eq(quoteParts.id, partId));
}

/**
 * Get all versions for an entity (newest first)
 */
export async function getCadVersions(
  entityType: CadEntityType,
  entityId: string
): Promise<CadFileVersion[]> {
  return db
    .select()
    .from(cadFileVersions)
    .where(
      and(
        eq(cadFileVersions.entityType, entityType),
        eq(cadFileVersions.entityId, entityId)
      )
    )
    .orderBy(desc(cadFileVersions.version));
}

/**
 * Get current (active) version for an entity
 */
export async function getCurrentCadVersion(
  entityType: CadEntityType,
  entityId: string
): Promise<CadFileVersion | undefined> {
  const [version] = await db
    .select()
    .from(cadFileVersions)
    .where(
      and(
        eq(cadFileVersions.entityType, entityType),
        eq(cadFileVersions.entityId, entityId),
        eq(cadFileVersions.isCurrentVersion, true)
      )
    )
    .orderBy(desc(cadFileVersions.version))
    .limit(1);
  return version;
}

/**
 * Get the latest version number for an entity
 */
export async function getLatestVersionNumber(
  entityType: CadEntityType,
  entityId: string
): Promise<number> {
  const versions = await getCadVersions(entityType, entityId);
  if (versions.length === 0) return 0;
  return Math.max(...versions.map((v) => v.version));
}

/**
 * Create new version (handles version increment, sets as current)
 */
export async function createCadVersion(
  entityType: CadEntityType,
  entityId: string,
  file: CreateCadVersionInput,
  uploadedBy: string,
  uploadedByEmail: string,
  notes?: string
): Promise<CadFileVersion> {
  return changeVersions(entityType, entityId, async (tx) => {
    const ofEntity = and(
      eq(cadFileVersions.entityType, entityType),
      eq(cadFileVersions.entityId, entityId)
    );
    const [latest] = await tx
      .select({ version: cadFileVersions.version })
      .from(cadFileVersions)
      .where(ofEntity)
      .orderBy(desc(cadFileVersions.version))
      .limit(1);

    // Unset current flag on all existing versions
    await tx
      .update(cadFileVersions)
      .set({ isCurrentVersion: false })
      .where(ofEntity);

    // Insert new version as current
    const [newVersion] = await tx
      .insert(cadFileVersions)
      .values({
        entityType,
        entityId,
        version: (latest?.version ?? 0) + 1,
        isCurrentVersion: true,
        s3Key: file.s3Key,
        fileName: file.fileName,
        fileSize: file.fileSize,
        contentType: file.contentType,
        uploadedBy,
        uploadedByEmail,
        notes,
      })
      .returning();

    await putOnPart(tx, entityType, entityId, file.s3Key);
    return newVersion;
  });
}

/**
 * Restore a previous version as current
 * Note: This does NOT copy the file, just sets the isCurrentVersion flag
 * The caller is responsible for updating the parent entity and triggering mesh regeneration
 */
export async function restoreVersion(
  versionId: string
): Promise<CadFileVersion> {
  // Get the version to restore
  const [versionToRestore] = await db
    .select()
    .from(cadFileVersions)
    .where(eq(cadFileVersions.id, versionId))
    .limit(1);

  if (!versionToRestore) {
    throw new Error("Version not found");
  }

  const { entityType, entityId } = versionToRestore;
  return changeVersions(entityType, entityId, async (tx) => {
    // Unset current flag on all versions for this entity
    await tx
      .update(cadFileVersions)
      .set({ isCurrentVersion: false })
      .where(
        and(
          eq(cadFileVersions.entityType, entityType),
          eq(cadFileVersions.entityId, entityId)
        )
      );

    // Set restored version as current
    const [updatedVersion] = await tx
      .update(cadFileVersions)
      .set({ isCurrentVersion: true })
      .where(eq(cadFileVersions.id, versionId))
      .returning();

    // Deleted since it was read: throwing brings the current version back.
    if (!updatedVersion) throw new Error("Version not found");
    await putOnPart(tx, entityType, entityId, updatedVersion.s3Key);
    return updatedVersion;
  });
}

/**
 * Get version by ID
 */
export async function getCadVersionById(
  versionId: string
): Promise<CadFileVersion | undefined> {
  const [version] = await db
    .select()
    .from(cadFileVersions)
    .where(eq(cadFileVersions.id, versionId))
    .limit(1);
  return version;
}

export type DeleteCadVersionResult =
  | { ok: true }
  | { ok: false; error: string; status: number };

/**
 * Remove a non-current CAD file version row and its S3 object (admin / cleanup).
 * Current version cannot be deleted — restore another revision first.
 */
export async function deleteCadVersion(
  versionId: string,
  userId: string,
  userEmail: string
): Promise<DeleteCadVersionResult> {
  const version = await getCadVersionById(versionId);
  if (!version) {
    return { ok: false, error: "Version not found", status: 404 };
  }
  // The condition also covers a version that was restored a moment ago.
  const [deleted] = await db
    .delete(cadFileVersions)
    .where(
      and(
        eq(cadFileVersions.id, versionId),
        eq(cadFileVersions.isCurrentVersion, false)
      )
    )
    .returning({ id: cadFileVersions.id });
  if (!deleted) {
    return {
      ok: false,
      error: "Cannot delete the current CAD version. Restore another version or upload a revision first.",
      status: 400,
    };
  }

  // A copied quote or an order can share the file.
  await deleteUnreferencedFile(version.s3Key);

  const entityType =
    version.entityType === "quote_part" ? "quote_part" : "part";

  await createEvent({
    entityType,
    entityId: version.entityId,
    eventType: "cad_version_deleted",
    eventCategory: "document",
    title: `CAD version v${version.version} deleted`,
    description: `Removed historical CAD file: ${version.fileName}`,
    metadata: {
      versionId,
      version: version.version,
      fileName: version.fileName,
      s3Key: version.s3Key,
    },
    userId,
    userEmail,
  });

  return { ok: true };
}

/**
 * Get version count for an entity
 */
export async function getCadVersionCount(
  entityType: CadEntityType,
  entityId: string
): Promise<number> {
  const versions = await getCadVersions(entityType, entityId);
  return versions.length;
}

/**
 * Backfill existing CAD file as v1 if no version history exists
 * This preserves files uploaded before version history was implemented
 *
 * @param entityType - "quote_part" or "part"
 * @param entityId - The entity ID
 * @param existingFile - Info about the existing file to backfill
 * @param systemNote - Note to add explaining this is a backfilled version
 * @returns The created version record, or null if no backfill was needed
 */
export async function backfillExistingCadFile(
  entityType: CadEntityType,
  entityId: string,
  existingFile: {
    s3Key: string;
    fileName: string;
    fileSize?: number;
    contentType?: string;
  } | null
): Promise<CadFileVersion | null> {
  // Check if there's an existing file to backfill
  if (!existingFile?.s3Key) {
    // No existing file, no backfill needed
    return null;
  }

  return changeVersions(entityType, entityId, async (tx) => {
    const [existingVersion] = await tx
      .select({ id: cadFileVersions.id })
      .from(cadFileVersions)
      .where(
        and(
          eq(cadFileVersions.entityType, entityType),
          eq(cadFileVersions.entityId, entityId)
        )
      )
      .limit(1);
    if (existingVersion) {
      // Already has version history, no backfill needed
      return null;
    }

    // Create v1 record for the existing file
    const [backfilledVersion] = await tx
      .insert(cadFileVersions)
      .values({
        entityType,
        entityId,
        version: 1,
        isCurrentVersion: true, // Will be unset when new version is created
        s3Key: existingFile.s3Key,
        fileName: existingFile.fileName,
        fileSize: existingFile.fileSize || null,
        contentType: existingFile.contentType || "application/octet-stream",
        uploadedBy: null, // Unknown - uploaded before version tracking
        uploadedByEmail: null,
        notes: "Original file (uploaded before version history)",
      })
      .returning();

    return backfilledVersion;
  });
}
