import { json } from "@remix-run/node";
import type { ActionFunctionArgs } from "@remix-run/node";
import { updatePart, getPart } from "~/lib/parts";
import { uploadFile } from "~/lib/s3.server";
import { createAttachment, discardStoredFile } from "~/lib/attachments";
import { requireAuth } from "~/lib/auth.server";

export async function action({ request, params }: ActionFunctionArgs) {
  const { headers } = await requireAuth(request);
  
  const partId = params.partId;
  if (!partId) {
    return json({ error: "Part ID is required" }, { status: 400 });
  }

  try {
    const formData = await request.formData();
    const file = formData.get("file") as File;

    if (!file) {
      return json({ error: "No file provided" }, { status: 400 });
    }

    // Get the existing part to check for old thumbnail
    const existingPart = await getPart(partId);

    // Convert File to Buffer
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Generate S3 key for the thumbnail
    const timestamp = Date.now();
    const key = `part-thumbnails/${partId}/${timestamp}-thumbnail.png`;

    // Upload to S3
    const uploadResult = await uploadFile({
      key,
      buffer,
      contentType: file.type || 'image/png',
      fileName: `${partId}-thumbnail.png`
    });

    // Create attachment record
    await createAttachment({
      fileName: uploadResult.fileName,
      fileSize: uploadResult.size,
      contentType: uploadResult.contentType,
      s3Key: uploadResult.key,
      s3Bucket: uploadResult.bucket,
      source: "system",
    });

    // Store just the S3 key (not a signed URL that expires)
    // Loaders will generate signed URLs on-demand
    await updatePart(partId, { thumbnailUrl: uploadResult.key });

    // After successful upload and update, drop the old thumbnail
    await discardStoredFile(existingPart?.thumbnailUrl);

    return json({ thumbnailUrl: uploadResult.key, success: true }, { headers });
  } catch (error) {
    console.error("Error uploading thumbnail:", error);
    return json({ error: "Failed to upload thumbnail" }, { status: 500 });
  }
}