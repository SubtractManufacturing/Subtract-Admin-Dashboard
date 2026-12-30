import { json, LoaderFunctionArgs } from "@remix-run/node";
import { requireAuth } from "~/lib/auth.server";
import { getCadVersions, backfillExistingCadFile } from "~/lib/cadVersions";
import { extractS3Key, getDownloadUrl } from "~/lib/s3.server";
import { quotePartUsesPlaceholderCad } from "~/lib/quote-part-assets.server";
import { db } from "~/lib/db";
import { quoteParts } from "~/lib/db/schema";
import { eq } from "drizzle-orm";

export async function loader({ request, params }: LoaderFunctionArgs) {
  await requireAuth(request);
  const { quotePartId } = params;

  if (!quotePartId) {
    return json({ error: "Quote Part ID is required" }, { status: 400 });
  }

  // Verify quote part exists
  const [quotePart] = await db
    .select({
      id: quoteParts.id,
      partFileUrl: quoteParts.partFileUrl,
      specifications: quoteParts.specifications,
    })
    .from(quoteParts)
    .where(eq(quoteParts.id, quotePartId))
    .limit(1);

  if (!quotePart) {
    return json({ error: "Quote part not found" }, { status: 404 });
  }

  try {
    // Backfill existing file as v1 if no version history exists. A drawing-only
    // part shows the placeholder model, which is not its CAD.
    if (quotePart.partFileUrl && !quotePartUsesPlaceholderCad(quotePart.specifications)) {
      const s3Key = extractS3Key(quotePart.partFileUrl);
      const fileName = s3Key.split('/').pop() || 'original-file';
      
      await backfillExistingCadFile("quote_part", quotePartId, {
        s3Key,
        fileName,
      });
    }

    // Get all versions for this quote part
    const versions = await getCadVersions("quote_part", quotePartId);

    // Generate signed download URLs for each version
    const versionsWithUrls = await Promise.all(
      versions.map(async (v) => {
        let downloadUrl: string | null = null;
        try {
          downloadUrl = await getDownloadUrl(v.s3Key, 3600); // 1 hour expiry
        } catch (error) {
          console.error(`Failed to generate URL for version ${v.id}:`, error);
        }

        return {
          id: v.id,
          version: v.version,
          isCurrentVersion: v.isCurrentVersion,
          fileName: v.fileName,
          fileSize: v.fileSize,
          contentType: v.contentType,
          uploadedBy: v.uploadedBy,
          uploadedByEmail: v.uploadedByEmail,
          uploadedAt: v.createdAt,
          notes: v.notes,
          downloadUrl,
        };
      })
    );

    return json({ versions: versionsWithUrls });
  } catch (error) {
    console.error("Error fetching CAD versions:", error);
    return json({
      error: error instanceof Error ? error.message : "Failed to fetch versions",
    }, { status: 500 });
  }
}
