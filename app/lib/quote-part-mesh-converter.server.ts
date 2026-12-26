/**
 * Mesh Converter for Quote Parts
 * Handles conversion of CAD files uploaded to quotes
 */

import { db } from "./db/index.js";
import { quoteParts } from "./db/schema";
import { and, eq, sql } from "drizzle-orm";
import {
  submitConversion,
  pollForCompletion,
  downloadConversionResult,
  detectFileFormat,
  getRecommendedOutputFormat,
  validateFileSize,
  isConversionEnabled,
  type ConversionOptions,
} from "./conversion-service.server";
import {
  uploadToS3,
  downloadFromS3,
  getDownloadUrl,
  extractS3Key,
} from "./s3.server";
import { discardStoredFile } from "./attachments";
import { getPlaceholderPartUrls } from "./developerSettings";
import {
  quotePartUsesPlaceholderCad,
  resolveQuotePartPreviewAssets,
  type PlaceholderPartUrls,
} from "./quote-part-assets.server";
import { getCurrentCadVersion } from "./cadVersions";
import { createEvent } from "./events";
import { queueCadConversion } from "./part-mesh-converter.server";

export interface QuotePartMeshConversionResult {
  success: boolean;
  meshUrl?: string;
  error?: string;
  jobId?: string;
  /** The part got other CAD while this ran; that upload has a job of its own. */
  superseded?: boolean;
}

/**
 * Convert a BREP file to mesh format for a quote part
 */
export async function convertQuotePartToMesh(
  quotePartId: string,
  brepFileUrl: string
): Promise<QuotePartMeshConversionResult> {
  // Check if conversion is enabled
  if (!isConversionEnabled()) {
    console.log("Mesh conversion service not configured - skipping conversion");
    await updateQuotePartConversionStatus(quotePartId, "skipped");
    return {
      success: false,
      error: "Mesh conversion service not configured",
    };
  }

  // Only report on the CAD this run started with.
  const cadAtStart = await getCadUrl(quotePartId);
  const setStatus = (status: ConversionStatus, error?: string | null, jobId?: string) =>
    updateQuotePartConversionStatus(quotePartId, status, error, jobId, cadAtStart);
  const superseded = {
    success: false,
    error: "The CAD file was replaced during the conversion",
    superseded: true,
  };

  try {
    // Update status to queued
    await setStatus("queued");

    const filename = extractS3Key(brepFileUrl).split("/").pop() || "";

    // Check file format
    const format = detectFileFormat(filename);
    if (format !== "brep") {
      await setStatus("failed", "File is not a BREP format");
      return {
        success: false,
        error: "File is not a BREP format that requires conversion",
      };
    }

    // Download file from S3
    const fileBuffer = await downloadFromS3(brepFileUrl);

    if (!fileBuffer) {
      await setStatus("failed", "Failed to download file from S3");
      return {
        success: false,
        error: "Failed to download file from storage",
      };
    }

    // Validate file size
    const sizeCheck = validateFileSize(fileBuffer.length);
    if (!sizeCheck.valid) {
      await setStatus("failed", sizeCheck.message);
      return {
        success: false,
        error: sizeCheck.message,
      };
    }

    // Submit for conversion
    const conversionOptions: ConversionOptions = {
      output_format: getRecommendedOutputFormat(),
      deflection: 0.1,
      angular_deflection: 0.5,
      async_processing: true,
    };

    const conversionJob = await submitConversion(
      fileBuffer,
      filename,
      conversionOptions
    );

    if (!conversionJob) {
      await setStatus("failed", "Failed to submit conversion job");
      return {
        success: false,
        error: "Failed to submit file for conversion",
      };
    }

    // Update status with job ID
    await setStatus("in_progress", null, conversionJob.job_id);

    // Poll for completion
    const completedJob = await pollForCompletion(conversionJob.job_id);

    if (!completedJob || completedJob.status === "failed") {
      const error = completedJob?.error || "Conversion failed";
      await setStatus("failed", error);
      return {
        success: false,
        error,
        jobId: conversionJob.job_id,
      };
    }

    if ((await getCadUrl(quotePartId)) !== brepFileUrl) return superseded;

    // Download converted file
    const result = await downloadConversionResult(conversionJob.job_id);

    if (!result) {
      await setStatus("failed", "Failed to download converted file");
      return {
        success: false,
        error: "Failed to download converted mesh",
        jobId: conversionJob.job_id,
      };
    }

    // Upload to S3 - sanitize filename to remove spaces and special characters
    const sanitizedFilename = result.filename
      .replace(/\s+/g, '-')  // Replace spaces with hyphens
      .replace(/[^a-zA-Z0-9._-]/g, '');  // Remove any other special characters
    const meshKey = `quote-parts/${quotePartId}/mesh/${sanitizedFilename}`;

    const meshUrl = await uploadToS3(
      result.buffer,
      meshKey,
      getMimeTypeForMesh(result.filename)
    );

    if (!meshUrl) {
      await setStatus("failed", "Failed to upload mesh to storage");
      return {
        success: false,
        error: "Failed to upload converted mesh to storage",
        jobId: conversionJob.job_id,
      };
    }

    // Update with the mesh URL, unless the CAD was replaced meanwhile
    const applied = await db
      .update(quoteParts)
      .set({
        partMeshUrl: meshUrl,
        conversionStatus: "completed",
        meshConversionCompletedAt: new Date(),
        meshConversionError: null,
      })
      .where(and(eq(quoteParts.id, quotePartId), eq(quoteParts.partFileUrl, brepFileUrl)))
      .returning({ id: quoteParts.id });
    if (applied.length === 0) return superseded;

    console.log(`Successfully converted quote part ${quotePartId} to mesh`);
    return {
      success: true,
      meshUrl,
      jobId: conversionJob.job_id,
    };
  } catch (error) {
    console.error(`Error converting quote part ${quotePartId}:`, error);
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    await setStatus("failed", errorMessage);
    return {
      success: false,
      error: errorMessage,
    };
  }
}

type ConversionStatus = "pending" | "queued" | "in_progress" | "completed" | "failed" | "skipped";

async function getCadUrl(quotePartId: string): Promise<string | null> {
  const [row] = await db
    .select({ partFileUrl: quoteParts.partFileUrl })
    .from(quoteParts)
    .where(eq(quoteParts.id, quotePartId));
  return row?.partFileUrl ?? null;
}

/**
 * Update quote part conversion status in database. With `onlyForCad`, a part that has
 * other CAD by now is left alone.
 */
async function updateQuotePartConversionStatus(
  quotePartId: string,
  status: ConversionStatus,
  error?: string | null,
  jobId?: string,
  onlyForCad?: string | null
) {
  const updates: {
    conversionStatus: ConversionStatus;
    meshConversionError?: string | null;
    meshConversionJobId?: string;
    meshConversionStartedAt?: Date;
    meshConversionCompletedAt?: Date;
    updatedAt: Date;
  } = {
    conversionStatus: status,
    meshConversionError: error,
    updatedAt: new Date(),
  };

  if (jobId) {
    updates.meshConversionJobId = jobId;
  }

  if (status === "in_progress" || status === "queued") {
    updates.meshConversionStartedAt = new Date();
  }

  if (status === "completed" || status === "failed") {
    updates.meshConversionCompletedAt = new Date();
  }

  await db
    .update(quoteParts)
    .set(updates)
    .where(
      and(
        eq(quoteParts.id, quotePartId),
        onlyForCad === undefined
          ? undefined
          : sql`${quoteParts.partFileUrl} is not distinct from ${onlyForCad}`,
      ),
    );
}

/**
 * Get MIME type for mesh file
 */
function getMimeTypeForMesh(filename: string): string {
  const extension = filename.toLowerCase().split(".").pop();

  switch (extension) {
    case "glb":
      return "model/gltf-binary";
    case "gltf":
      return "model/gltf+json";
    case "obj":
      return "model/obj";
    case "stl":
      return "model/stl";
    default:
      return "application/octet-stream";
  }
}

/**
 * Trigger mesh conversion for a quote part if needed
 */
export async function triggerQuotePartMeshConversion(
  quotePartId: string,
  fileUrl: string,
) {
  if (!isConversionEnabled()) {
    return;
  }

  const filename = extractS3Key(fileUrl).split("/").pop() || "";
  const format = detectFileFormat(filename);

  if (format !== "brep") {
    await updateQuotePartConversionStatus(quotePartId, "skipped");
    return;
  }

  await updateQuotePartConversionStatus(quotePartId, "queued");

  const jobId = await queueCadConversion({
    entityType: "quote_part",
    entityId: quotePartId,
  });

  if (jobId) {
    console.log(
      `[MeshConverter] Queued CAD conversion for quote part ${quotePartId} (job ${jobId})`,
    );
  } else {
    console.error(
      `[MeshConverter] Failed to queue CAD conversion for quote part ${quotePartId}`,
    );
    await updateQuotePartConversionStatus(
      quotePartId,
      "failed",
      "Failed to enqueue conversion job",
    );
  }
}

/**
 * Get conversion status for a quote part
 */
export async function getQuotePartConversionStatus(quotePartId: string) {
  const [quotePart] = await db
    .select({
      id: quoteParts.id,
      partName: quoteParts.partName,
      partFileUrl: quoteParts.partFileUrl,
      partMeshUrl: quoteParts.partMeshUrl,
      specifications: quoteParts.specifications,
      conversionStatus: quoteParts.conversionStatus,
      meshConversionError: quoteParts.meshConversionError,
      meshConversionJobId: quoteParts.meshConversionJobId,
      meshConversionStartedAt: quoteParts.meshConversionStartedAt,
      meshConversionCompletedAt: quoteParts.meshConversionCompletedAt,
    })
    .from(quoteParts)
    .where(eq(quoteParts.id, quotePartId));

  if (!quotePart) {
    return null;
  }

  const globalPlaceholder = await getPlaceholderPartUrls();
  const preview = resolveQuotePartPreviewAssets(
    {
      specifications: quotePart.specifications,
      partFileUrl: quotePart.partFileUrl,
      partMeshUrl: quotePart.partMeshUrl,
      conversionStatus: quotePart.conversionStatus,
    },
    globalPlaceholder
  );

  const usesPh = quotePartUsesPlaceholderCad(quotePart.specifications);
  const hasMeshFile = usesPh
    ? preview.effectiveConversionStatus === "completed" && !!preview.meshKey
    : !!quotePart.partMeshUrl;
  const hasModelFile = usesPh
    ? !!preview.cadKey && preview.effectiveConversionStatus === "completed"
    : !!quotePart.partFileUrl;

  return {
    part: {
      id: quotePart.id,
      name: quotePart.partName,
      hasModelFile,
      hasMeshFile,
      meshUrl: preview.meshKey ?? quotePart.partMeshUrl,
    },
    conversion: {
      status: quotePart.conversionStatus,
      error: quotePart.meshConversionError,
      jobId: quotePart.meshConversionJobId,
      startedAt: quotePart.meshConversionStartedAt,
      completedAt: quotePart.meshConversionCompletedAt,
    },
  };
}

/**
 * Get signed URL for quote part mesh file
 */
export async function getQuotePartMeshUrl(
  quotePartId: string,
  cachedGlobalPlaceholder?: PlaceholderPartUrls
): Promise<{ url: string } | { error: string }> {
  try {
    const [quotePart] = await db
      .select({
        id: quoteParts.id,
        partMeshUrl: quoteParts.partMeshUrl,
        specifications: quoteParts.specifications,
        partFileUrl: quoteParts.partFileUrl,
        conversionStatus: quoteParts.conversionStatus,
      })
      .from(quoteParts)
      .where(eq(quoteParts.id, quotePartId));

    if (!quotePart) {
      return { error: "Quote part not found" };
    }

    const globalPlaceholder =
      cachedGlobalPlaceholder ?? (await getPlaceholderPartUrls());
    const preview = resolveQuotePartPreviewAssets(
      {
        specifications: quotePart.specifications,
        partFileUrl: quotePart.partFileUrl,
        partMeshUrl: quotePart.partMeshUrl,
        conversionStatus: quotePart.conversionStatus,
      },
      globalPlaceholder
    );

    const meshSource = preview.meshKey ?? quotePart.partMeshUrl;
    if (!meshSource?.trim()) {
      return { error: "Quote part has no mesh file" };
    }

    if (preview.effectiveConversionStatus !== "completed") {
      return { error: "Quote part has no mesh file" };
    }

    const { getDownloadUrl } = await import("./s3.server.js");
    const key = extractS3Key(meshSource.trim());
    const signedUrl = await getDownloadUrl(key, 3600);

    return { url: signedUrl };
  } catch (error) {
    console.error("Error getting quote part mesh URL:", error);
    return { error: "Failed to generate mesh URL" };
  }
}

/**
 * Delete existing mesh and thumbnail for a quote part before generating new one
 * Called when uploading revision or restoring version
 */
export async function deleteQuotePartMesh(
  quotePartId: string,
  userId: string,
  userEmail: string,
  reason: "revision" | "restore" | "admin"
): Promise<void> {
  // Get current mesh and thumbnail URLs
  const [quotePart] = await db
    .select({
      partMeshUrl: quoteParts.partMeshUrl,
      thumbnailUrl: quoteParts.thumbnailUrl,
    })
    .from(quoteParts)
    .where(eq(quoteParts.id, quotePartId));

  if (!quotePart?.partMeshUrl && !quotePart?.thumbnailUrl) return;

  // Clear mesh and thumbnail URLs in database
  await db
    .update(quoteParts)
    .set({
      partMeshUrl: null,
      thumbnailUrl: null,
      conversionStatus: "pending",
      meshConversionError: null,
      meshConversionJobId: null,
      updatedAt: new Date(),
    })
    .where(eq(quoteParts.id, quotePartId));

  // A quote, its order and copies of it can share these files.
  await discardStoredFile(quotePart.partMeshUrl, { userId, userEmail });
  await discardStoredFile(quotePart.thumbnailUrl, { userId, userEmail });

  // Log event
  await createEvent({
    entityType: "quote_part",
    entityId: quotePartId,
    eventType: "cad_mesh_deleted",
    eventCategory: "document",
    title: "Mesh and thumbnail deleted",
    description: `Previous mesh and thumbnail deleted due to ${reason}`,
    metadata: {
      previousMeshUrl: quotePart.partMeshUrl,
      previousThumbnailUrl: quotePart.thumbnailUrl,
      reason
    },
    userId,
    userEmail,
  });
}

/**
 * Full revision workflow: delete old mesh, update CAD file URL, trigger conversion
 */
export async function handleCadRevision(
  quotePartId: string,
  newCadS3Key: string,
  userId: string,
  userEmail: string
): Promise<void> {
  // 1. Delete existing mesh
  await deleteQuotePartMesh(quotePartId, userId, userEmail, "revision");

  // With two changes at once, both end on the version that was made current last.
  const cadKey = (await getCurrentCadVersion("quote_part", quotePartId))?.s3Key ?? newCadS3Key;

  // 2. Update quotePart with new CAD file URL
  await db
    .update(quoteParts)
    .set({
      partFileUrl: cadKey,
      partMeshUrl: null, // An old conversion may have just finished.
      conversionStatus: "pending",
      updatedAt: new Date(),
    })
    .where(eq(quoteParts.id, quotePartId));

  // 3. Trigger mesh conversion for new CAD
  await triggerQuotePartMeshConversion(quotePartId, cadKey);
}

/**
 * Restore version workflow: delete current mesh, set version as current, trigger conversion
 */
export async function handleVersionRestore(
  quotePartId: string,
  restoredVersionS3Key: string,
  userId: string,
  userEmail: string
): Promise<void> {
  // 1. Delete existing mesh
  await deleteQuotePartMesh(quotePartId, userId, userEmail, "restore");

  // With two changes at once, both end on the version that was made current last.
  const cadKey = (await getCurrentCadVersion("quote_part", quotePartId))?.s3Key ?? restoredVersionS3Key;

  // 2. Update quotePart with restored CAD file URL
  await db
    .update(quoteParts)
    .set({
      partFileUrl: cadKey,
      partMeshUrl: null, // An old conversion may have just finished.
      conversionStatus: "pending",
      updatedAt: new Date(),
    })
    .where(eq(quoteParts.id, quotePartId));

  // 3. Trigger mesh conversion for restored CAD
  await triggerQuotePartMeshConversion(quotePartId, cadKey);
}

/**
 * Get signed download URL for CAD file
 */
export async function getQuotePartCadUrl(quotePartId: string): Promise<{ url: string } | { error: string }> {
  try {
    const [quotePart] = await db
      .select({
        id: quoteParts.id,
        partFileUrl: quoteParts.partFileUrl,
      })
      .from(quoteParts)
      .where(eq(quoteParts.id, quotePartId));

    if (!quotePart) {
      return { error: "Quote part not found" };
    }

    if (!quotePart.partFileUrl) {
      return { error: "Quote part has no CAD file" };
    }

    const key = extractS3Key(quotePart.partFileUrl);
    const signedUrl = await getDownloadUrl(key, 3600); // 1 hour expiry

    return { url: signedUrl };
  } catch (error) {
    console.error("Error getting quote part CAD URL:", error);
    return { error: "Failed to generate CAD URL" };
  }
}
