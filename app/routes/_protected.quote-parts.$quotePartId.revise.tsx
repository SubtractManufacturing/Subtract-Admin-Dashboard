import { randomUUID } from "node:crypto";
import {
  json,
  ActionFunctionArgs,
  unstable_parseMultipartFormData,
  unstable_createMemoryUploadHandler,
} from "@remix-run/node";
import { requireAuth } from "~/lib/auth.server";
import { canUserUploadCadRevision } from "~/lib/featureFlags";
import { createCadVersion, getLatestVersionNumber, backfillExistingCadFile } from "~/lib/cadVersions";
import { remakeMeshForNewCad } from "~/lib/quote-part-mesh-converter.server";
import { extractS3Key, uploadFile } from "~/lib/s3.server";
import { deleteUnreferencedFile } from "~/lib/attachments";
import { createEvent } from "~/lib/events";
import { db } from "~/lib/db";
import { quoteParts, quotes } from "~/lib/db/schema";
import { ACCEPTED_QUOTE_ERROR, isQuoteAccepted } from "~/lib/quote-detail/acceptance";
import { eq } from "drizzle-orm";

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB

export async function action({ request, params }: ActionFunctionArgs) {
  const { user, userDetails } = await requireAuth(request);
  const { quotePartId } = params;

  if (!quotePartId) {
    return json({ error: "Quote Part ID is required" }, { status: 400 });
  }

  // Feature flag check
  const canRevise = await canUserUploadCadRevision(userDetails?.role);
  if (!canRevise) {
    return json({ error: "CAD revisions are not enabled for your account" }, { status: 403 });
  }

  // Verify quote part exists and get quote ID and existing file info for event logging
  const [quotePart] = await db
    .select({
      id: quoteParts.id,
      partName: quoteParts.partName,
      quoteId: quoteParts.quoteId,
      quoteStatus: quotes.status,
      convertedToOrderId: quotes.convertedToOrderId,
      partFileUrl: quoteParts.partFileUrl,
      specifications: quoteParts.specifications,
    })
    .from(quoteParts)
    .leftJoin(quotes, eq(quotes.id, quoteParts.quoteId))
    .where(eq(quoteParts.id, quotePartId))
    .limit(1);

  if (!quotePart) {
    return json({ error: "Quote part not found" }, { status: 404 });
  }

  if (isQuoteAccepted({ status: quotePart.quoteStatus ?? "", convertedToOrderId: quotePart.convertedToOrderId })) {
    return json({ error: ACCEPTED_QUOTE_ERROR }, { status: 400 });
  }

  let uploadedKey: string | null = null;
  try {
    // Parse multipart form data
    const uploadHandler = unstable_createMemoryUploadHandler({
      maxPartSize: MAX_FILE_SIZE,
    });

    const formData = await unstable_parseMultipartFormData(request, uploadHandler);
    const file = formData.get("file") as File | null;
    const notes = formData.get("notes") as string | null;

    if (!file || file.size === 0) {
      return json({ error: "No file provided" }, { status: 400 });
    }

    // Validate file type
    const allowedExtensions = [".step", ".stp", ".iges", ".igs", ".brep"];
    const fileExtension = file.name.toLowerCase().slice(file.name.lastIndexOf("."));
    if (!allowedExtensions.includes(fileExtension)) {
      return json({
        error: `Invalid file type. Allowed types: ${allowedExtensions.join(", ")}`,
      }, { status: 400 });
    }

    const specs = (quotePart.specifications as Record<string, unknown> | null) ?? {};
    const usesPlaceholderCad = specs.usesPlaceholderCad === true;

    if (quotePart.partFileUrl && !usesPlaceholderCad) {
      const existingKey = extractS3Key(quotePart.partFileUrl);
      await backfillExistingCadFile("quote_part", quotePartId, {
        s3Key: existingKey,
        fileName: existingKey.split("/").pop() || "original-file",
      });
    }

    const currentVersionNumber = await getLatestVersionNumber("quote_part", quotePartId);
    const nextVersion = currentVersionNumber + 1;

    // Convert File to Buffer
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Sanitize filename for S3
    const sanitizedFileName = file.name
      .replace(/\s+/g, "-")
      .replace(/[^a-zA-Z0-9._-]/g, "");

    // Two uploads at once get the same number here, so the folder is unique
    const s3Key = `quote-parts/${quotePartId}/source/v${nextVersion}-${randomUUID()}/${sanitizedFileName}`;
    await uploadFile({
      key: s3Key,
      buffer,
      contentType: file.type || "application/octet-stream",
      fileName: sanitizedFileName,
    });
    uploadedKey = s3Key;

    // Create version record
    const version = await createCadVersion(
      "quote_part",
      quotePartId,
      {
        s3Key,
        fileName: file.name,
        fileSize: file.size,
        contentType: file.type || "application/octet-stream",
      },
      user.id,
      user.email || userDetails?.name || "unknown",
      notes || undefined
    );

    // Handle revision workflow (delete old mesh, update CAD URL, trigger conversion)
    await remakeMeshForNewCad(
      quotePartId,
      s3Key,
      user.id,
      user.email || userDetails?.name || "unknown",
      "revision"
    );

    if (usesPlaceholderCad) {
      await db
        .update(quoteParts)
        .set({
          specifications: {
            ...specs,
            usesPlaceholderCad: false,
            primarySource: "cad",
          },
          updatedAt: new Date(),
        })
        .where(eq(quoteParts.id, quotePartId));
    }

    // Log event on quote_part
    await createEvent({
      entityType: "quote_part",
      entityId: quotePartId,
      eventType: "cad_revision_uploaded",
      eventCategory: "document",
      title: `CAD file revised to v${version.version}`,
      description: `Uploaded new revision: ${file.name}`,
      metadata: {
        version: version.version,
        fileName: file.name,
        fileSize: file.size,
        notes: notes || undefined,
      },
      userId: user.id,
      userEmail: user.email || userDetails?.name || undefined,
    });

    // Also log event on parent quote for visibility in quote timeline
    if (quotePart.quoteId) {
      await createEvent({
        entityType: "quote",
        entityId: quotePart.quoteId.toString(),
        eventType: "cad_revision_uploaded",
        eventCategory: "document",
        title: `CAD revised: ${quotePart.partName || "Part"}`,
        description: `Uploaded v${version.version}: ${file.name}`,
        metadata: {
          quotePartId,
          partName: quotePart.partName,
          version: version.version,
          fileName: file.name,
        },
        userId: user.id,
        userEmail: user.email || userDetails?.name || undefined,
      });
    }

    return json({
      success: true,
      version: version.version,
      versionId: version.id,
    });
  } catch (error) {
    if (error instanceof Error && error.message === ACCEPTED_QUOTE_ERROR) {
      // Accepted while this request ran.
      await deleteUnreferencedFile(uploadedKey);
      return json({ error: ACCEPTED_QUOTE_ERROR }, { status: 400 });
    }
    console.error("Error uploading CAD revision:", error);
    return json({
      error: error instanceof Error ? error.message : "Failed to upload revision",
    }, { status: 500 });
  }
}
