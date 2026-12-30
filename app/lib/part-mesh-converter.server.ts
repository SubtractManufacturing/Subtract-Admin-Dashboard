/**
 * Mesh Converter for Customer Parts
 * Handles conversion of CAD files on customer parts (used in orders)
 */

import { randomUUID } from "node:crypto";
import { db } from "./db/index.js";
import { parts } from "./db/schema";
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
import { uploadToS3, downloadFromS3, extractS3Key, getDownloadUrl } from "./s3.server";
import { discardStoredFile } from "./attachments";
import { createEvent } from "./events";
import { sendCadConversionJob } from "./queue/producer.server";
import type { CadConversionPayload } from "./queue/types";

export interface PartMeshConversionResult {
  success: boolean;
  meshUrl?: string;
  error?: string;
  jobId?: string;
  /** The part got other CAD while this ran; that upload has a job of its own. */
  superseded?: boolean;
}

/**
 * Convert a BREP file to mesh format for a part
 */
export async function convertPartToMesh(
  partId: string,
  brepFileUrl: string
): Promise<PartMeshConversionResult> {
  // Check if conversion is enabled
  if (!isConversionEnabled()) {
    await updatePartConversionStatus(partId, "skipped");
    return {
      success: false,
      error: "Mesh conversion service not configured",
    };
  }

  // Only report on the CAD this run started with.
  const cadAtStart = await getCadUrl(partId);
  const setStatus = (status: ConversionStatus, error?: string | null, jobId?: string) =>
    updatePartConversionStatus(partId, status, error, jobId, cadAtStart);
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

    if ((await getCadUrl(partId)) !== brepFileUrl) return superseded;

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

    const meshKey = meshStorageKey(`parts/${partId}`, result.filename);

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
      .update(parts)
      .set({
        partMeshUrl: meshUrl,
        meshConversionStatus: "completed",
        meshConversionCompletedAt: new Date(),
        meshConversionError: null,
      })
      .where(and(eq(parts.id, partId), eq(parts.partFileUrl, brepFileUrl)))
      .returning({ id: parts.id });
    if (applied.length === 0) {
      await discardStoredFile(meshUrl);
      return superseded;
    }

    return {
      success: true,
      meshUrl,
      jobId: conversionJob.job_id,
    };
  } catch (error) {
    console.error(`Error converting part ${partId}:`, error);
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    await setStatus("failed", errorMessage);
    return {
      success: false,
      error: errorMessage,
    };
  }
}

/**
 * Where to keep a new mesh. Every conversion has its own folder, so a slow one
 * can neither overwrite nor delete the mesh of a newer one.
 */
export function meshStorageKey(folder: string, meshName: string): string {
  const name = meshName.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9._-]/g, "");
  return `${folder}/mesh/${randomUUID()}/${name}`;
}

type ConversionStatus = "pending" | "queued" | "in_progress" | "completed" | "failed" | "skipped";

async function getCadUrl(partId: string): Promise<string | null> {
  const [row] = await db
    .select({ partFileUrl: parts.partFileUrl })
    .from(parts)
    .where(eq(parts.id, partId));
  return row?.partFileUrl ?? null;
}

/**
 * Update part conversion status in database. With `onlyForCad`, a part that has
 * other CAD by now is left alone.
 */
async function updatePartConversionStatus(
  partId: string,
  status: ConversionStatus,
  error?: string | null,
  jobId?: string,
  onlyForCad?: string | null
) {
  const updates: {
    meshConversionStatus: ConversionStatus;
    meshConversionError?: string | null;
    meshConversionJobId?: string;
    meshConversionStartedAt?: Date;
    meshConversionCompletedAt?: Date;
    updatedAt: Date;
  } = {
    meshConversionStatus: status,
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

  const updated = await db
    .update(parts)
    .set(updates)
    .where(
      and(
        eq(parts.id, partId),
        onlyForCad === undefined
          ? undefined
          : sql`${parts.partFileUrl} is not distinct from ${onlyForCad}`,
      ),
    )
    .returning({ id: parts.id });
  return updated.length > 0;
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

/** Queues a conversion job. Null means no job exists, whether the queue refused it or could not be reached. */
export async function queueCadConversion(payload: CadConversionPayload): Promise<string | null> {
  try {
    return await sendCadConversionJob(payload);
  } catch (error) {
    console.error(`[MeshConverter] Failed to reach the queue for ${payload.entityType} ${payload.entityId}:`, error);
    return null;
  }
}

/**
 * Trigger mesh conversion for a part if needed
 */
export async function triggerPartMeshConversion(
  partId: string,
  fileUrl: string,
  /** Do nothing when the part has other CAD by now. */
  onlyForCad?: string,
) {
  if (!isConversionEnabled()) {
    return;
  }

  const filename = extractS3Key(fileUrl).split("/").pop() || "";
  const format = detectFileFormat(filename);

  if (format !== "brep") {
    await updatePartConversionStatus(partId, "skipped", undefined, undefined, onlyForCad);
    return;
  }

  if (!(await updatePartConversionStatus(partId, "queued", undefined, undefined, onlyForCad))) return;

  const jobId = await queueCadConversion({
    entityType: "part",
    entityId: partId,
  });

  if (jobId) {
    console.log(
      `[MeshConverter] Queued CAD conversion for part ${partId} (job ${jobId})`,
    );
  } else {
    console.error(
      `[MeshConverter] Failed to queue CAD conversion for part ${partId}`,
    );
    await updatePartConversionStatus(
      partId,
      "failed",
      "Failed to enqueue conversion job",
      undefined,
      onlyForCad,
    );
  }
}

/**
 * Get signed URL for part mesh file
 */
export async function getPartMeshUrl(partId: string): Promise<{ url: string } | { error: string }> {
  try {
    const [part] = await db
      .select({
        id: parts.id,
        partMeshUrl: parts.partMeshUrl,
      })
      .from(parts)
      .where(eq(parts.id, partId));

    if (!part) {
      return { error: "Part not found" };
    }

    if (!part.partMeshUrl) {
      return { error: "Part has no mesh file" };
    }

    const key = extractS3Key(part.partMeshUrl);
    const signedUrl = await getDownloadUrl(key, 3600);

    return { url: signedUrl };
  } catch (error) {
    console.error("Error getting part mesh URL:", error);
    return { error: "Failed to generate mesh URL" };
  }
}

/**
 * Delete existing mesh and thumbnail for a part
 */
export async function deletePartMesh(
  partId: string,
  userId: string,
  userEmail: string,
  reason: "revision" | "restore" | "admin",
  /** Leave the files alone when the part has other CAD by now. */
  onlyForCad?: string
): Promise<void> {
  const part = await db.transaction(async (tx) => {
    const [part] = await tx
      .select({
        partMeshUrl: parts.partMeshUrl,
        thumbnailUrl: parts.thumbnailUrl,
      })
      .from(parts)
      .where(and(eq(parts.id, partId), onlyForCad ? eq(parts.partFileUrl, onlyForCad) : undefined))
      .for("update");

    if (!part?.partMeshUrl && !part?.thumbnailUrl) return;

    // Clear mesh and thumbnail URLs in database
    await tx
      .update(parts)
      .set({
        partMeshUrl: null,
        thumbnailUrl: null,
        meshConversionStatus: "pending",
        meshConversionError: null,
        meshConversionJobId: null,
        updatedAt: new Date(),
      })
      .where(eq(parts.id, partId));
    return part;
  });
  if (!part) return;

  // A quote, its order and copies of it can share these files.
  await discardStoredFile(part.partMeshUrl, { userId, userEmail });
  await discardStoredFile(part.thumbnailUrl, { userId, userEmail });

  // Log event
  await createEvent({
    entityType: "part",
    entityId: partId,
    eventType: "cad_mesh_deleted",
    eventCategory: "document",
    title: "Mesh and thumbnail deleted",
    description: `Previous mesh and thumbnail deleted due to ${reason}`,
    metadata: {
      previousMeshUrl: part.partMeshUrl,
      previousThumbnailUrl: part.thumbnailUrl,
      reason
    },
    userId,
    userEmail,
  });
}

/**
 * Remake the mesh after another CAD version was made current. The version change
 * already put its file on the part (see `putOnPart` in cadVersions.ts). When yet
 * another one replaced it, that change remakes the mesh.
 */
export async function remakeMeshForNewCad(
  partId: string,
  cadKey: string,
  userId: string,
  userEmail: string,
  reason: "revision" | "restore"
): Promise<void> {
  if ((await getCadUrl(partId)) !== cadKey) return;
  await deletePartMesh(partId, userId, userEmail, reason, cadKey);
  await db
    .update(parts)
    .set({
      partMeshUrl: null, // An old conversion may have just finished.
      meshConversionStatus: "pending",
      updatedAt: new Date(),
    })
    .where(and(eq(parts.id, partId), eq(parts.partFileUrl, cadKey)));
  await triggerPartMeshConversion(partId, cadKey, cadKey);
}

/**
 * Get signed download URL for part CAD file
 */
export async function getPartCadUrl(partId: string): Promise<{ url: string } | { error: string }> {
  try {
    const [part] = await db
      .select({
        id: parts.id,
        partFileUrl: parts.partFileUrl,
      })
      .from(parts)
      .where(eq(parts.id, partId));

    if (!part) {
      return { error: "Part not found" };
    }

    if (!part.partFileUrl) {
      return { error: "Part has no CAD file" };
    }

    const key = extractS3Key(part.partFileUrl);
    const signedUrl = await getDownloadUrl(key, 3600);

    return { url: signedUrl };
  } catch (error) {
    console.error("Error getting part CAD URL:", error);
    return { error: "Failed to generate CAD URL" };
  }
}
