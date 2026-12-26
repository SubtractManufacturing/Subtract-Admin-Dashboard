/**
 * Mesh Converter Utilities
 * High-level functions for converting BREP files to mesh formats
 */

import { db } from "./db/index.js";
import { parts } from "./db/schema";
import { and, eq, count, isNotNull } from "drizzle-orm";
import { checkConversionStatus } from "./conversion-service.server";
import { convertPartToMesh, queueCadConversion } from "./part-mesh-converter.server";

export interface MeshConversionResult {
  success: boolean;
  meshUrl?: string;
  error?: string;
  jobId?: string;
}

export { convertPartToMesh };

/**
 * Update part conversion status in database
 */
async function updatePartConversionStatus(
  partId: string,
  status: string,
  error?: string | null,
  jobId?: string,
  meshUrl?: string
) {
  const updates: {
    meshConversionStatus: string;
    meshConversionError?: string | null;
    meshConversionJobId?: string;
    partMeshUrl?: string;
    meshConversionStartedAt?: Date;
    meshConversionCompletedAt?: Date;
  } = {
    meshConversionStatus: status,
    meshConversionError: error,
  };

  if (jobId) {
    updates.meshConversionJobId = jobId;
  }

  if (meshUrl) {
    updates.partMeshUrl = meshUrl;
  }

  if (status === "in_progress" || status === "queued") {
    updates.meshConversionStartedAt = new Date();
  }

  if (status === "completed" || status === "failed") {
    updates.meshConversionCompletedAt = new Date();
  }

  await db.update(parts)
    .set(updates)
    .where(eq(parts.id, partId));
}

/**
 * Retry failed conversions for a part
 */
export async function retryPartConversion(
  partId: string,
): Promise<MeshConversionResult> {
  const [part] = await db.select().from(parts).where(eq(parts.id, partId));

  if (!part) {
    return { success: false, error: "Part not found" };
  }

  if (!part.partFileUrl) {
    return { success: false, error: "Part has no BREP file to convert" };
  }

  await updatePartConversionStatus(partId, "queued");

  const jobId = await queueCadConversion({
    entityType: "part",
    entityId: partId,
  });

  if (!jobId) {
    await updatePartConversionStatus(
      partId,
      "failed",
      "Failed to enqueue conversion job",
    );
    return { success: false, error: "Failed to enqueue conversion job" };
  }

  return { success: true, jobId };
}

/**
 * Batch convert multiple parts
 */
export async function batchConvertParts(
  partIds: string[],
): Promise<Map<string, MeshConversionResult>> {
  const results = new Map<string, MeshConversionResult>();

  for (const partId of partIds) {
    const [part] = await db.select().from(parts).where(eq(parts.id, partId));

    if (!part || !part.partFileUrl) {
      results.set(partId, {
        success: false,
        error: "Part not found or has no BREP file",
      });
      continue;
    }

    await updatePartConversionStatus(partId, "queued");

    const jobId = await queueCadConversion({
      entityType: "part",
      entityId: partId,
    });

    if (!jobId) {
      await updatePartConversionStatus(
        partId,
        "failed",
        "Failed to enqueue conversion job",
      );
    }

    results.set(
      partId,
      jobId
        ? { success: true, jobId }
        : { success: false, error: "Failed to enqueue" },
    );
  }

  return results;
}

/**
 * Get conversion statistics
 */
export async function getConversionStats() {
  const stats = await db.select({
    status: parts.meshConversionStatus,
    count: count(),
  })
  .from(parts)
  .groupBy(parts.meshConversionStatus);

  return stats.reduce((acc: Record<string, number>, { status, count }: { status: string | null, count: number }) => {
    if (status) {
      acc[status] = count;
    }
    return acc;
  }, {} as Record<string, number>);
}

/**
 * Find parts that need conversion
 */
export async function findPartsNeedingConversion() {
  return await db.select()
    .from(parts)
    .where(and(eq(parts.meshConversionStatus, "pending"), isNotNull(parts.partFileUrl)))
    .limit(10); // Process in batches
}

/**
 * Get conversion status for a part
 */
export async function getPartConversionStatus(partId: string) {
  const [part] = await db.select({
    id: parts.id,
    partName: parts.partName,
    partFileUrl: parts.partFileUrl,
    partMeshUrl: parts.partMeshUrl,
    meshConversionStatus: parts.meshConversionStatus,
    meshConversionError: parts.meshConversionError,
    meshConversionJobId: parts.meshConversionJobId,
    meshConversionStartedAt: parts.meshConversionStartedAt,
    meshConversionCompletedAt: parts.meshConversionCompletedAt,
  })
  .from(parts)
  .where(eq(parts.id, partId));

  if (!part) {
    return null;
  }

  return {
    part: {
      id: part.id,
      name: part.partName,
      hasModelFile: !!part.partFileUrl,
      hasMeshFile: !!part.partMeshUrl,
      meshUrl: part.partMeshUrl,
    },
    conversion: {
      status: part.meshConversionStatus,
      error: part.meshConversionError,
      jobId: part.meshConversionJobId,
      startedAt: part.meshConversionStartedAt,
      completedAt: part.meshConversionCompletedAt,
    },
  };
}

/**
 * Get conversion status with live updates for a part
 */
export async function getPartConversionStatusWithLive(partId: string) {
  const conversionData = await getPartConversionStatus(partId);

  if (!conversionData) {
    return null;
  }

  // If there's an active job, check its current status
  let liveStatus = null;
  if (conversionData.conversion.jobId && conversionData.conversion.status === "in_progress") {
    liveStatus = await checkConversionStatus(conversionData.conversion.jobId);
  }

  return {
    ...conversionData,
    conversion: {
      ...conversionData.conversion,
      liveStatus: liveStatus,
    },
  };
}

/**
 * Trigger conversion for a part
 */
export async function triggerPartConversion(
  partId: string,
  action: "convert" | "retry",
) {
  const [part] = await db.select().from(parts).where(eq(parts.id, partId));

  if (!part) {
    return { success: false, error: "Part not found" };
  }

  if (!part.partFileUrl) {
    return { success: false, error: "Part has no model file to convert" };
  }

  if (
    action === "convert" &&
    part.partMeshUrl &&
    part.meshConversionStatus === "completed"
  ) {
    return {
      success: true,
      message: "Part already has a mesh file",
      meshUrl: part.partMeshUrl,
    };
  }

  if (action === "retry") {
    await updatePartConversionStatus(partId, "pending");
  }

  await updatePartConversionStatus(partId, "queued");

  const jobId = await queueCadConversion({
    entityType: "part",
    entityId: partId,
  });

  if (!jobId) {
    await updatePartConversionStatus(
      partId,
      "failed",
      "Failed to enqueue conversion job",
    );
    return { success: false, error: "Failed to enqueue conversion job" };
  }

  return {
    success: true,
    message: "Conversion queued",
    jobId,
  };
}

/**
 * Handle batch conversion actions
 */
export async function handleBatchConversion(action: string, partIds?: string[]) {
  switch (action) {
    case "convert-selected": {
      if (!partIds || partIds.length === 0) {
        return {
          success: false,
          error: "Part IDs are required for selected conversion"
        };
      }

      const results = await batchConvertParts(partIds);

      // Convert Map to object for JSON serialization
      const resultsObj: Record<string, MeshConversionResult> = {};
      for (const [partId, result] of results) {
        resultsObj[partId] = result;
      }

      return {
        success: true,
        message: `Started conversion for ${partIds.length} parts`,
        results: resultsObj,
        stats: await getConversionStats(),
      };
    }

    case "convert-pending": {
      const pendingParts = await findPartsNeedingConversion();

      if (pendingParts.length === 0) {
        return {
          success: true,
          message: "No parts pending conversion",
          stats: await getConversionStats(),
        };
      }

      const pendingPartIds = pendingParts.map(p => p.id);
      const results = await batchConvertParts(pendingPartIds);

      // Convert Map to object for JSON serialization
      const resultsObj: Record<string, MeshConversionResult> = {};
      for (const [partId, result] of results) {
        resultsObj[partId] = result;
      }

      return {
        success: true,
        message: `Started conversion for ${pendingPartIds.length} pending parts`,
        results: resultsObj,
        stats: await getConversionStats(),
      };
    }

    default:
      return {
        success: false,
        error: "Invalid action. Use 'convert-selected' or 'convert-pending'"
      };
  }
}