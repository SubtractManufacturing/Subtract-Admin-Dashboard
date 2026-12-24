import {
  json,
  MaxPartSizeExceededError,
  unstable_createMemoryUploadHandler,
  unstable_parseMultipartFormData,
} from "@remix-run/node";
import { and, eq } from "drizzle-orm";
import { authorize } from "~/lib/authorization/authorize";
import { db } from "~/lib/db";
import { attachments, orderAttachments, orders } from "~/lib/db/schema";
import { createEvent } from "~/lib/events";
import { deleteFile, uploadFile, type UploadResult } from "~/lib/s3.server";
import {
  checkDocuments,
  documentTags,
  documentType,
  maxBatchSize,
  maxFiles,
  maxFileSize,
} from "./documents";
import { notFound, type VendorActor } from "./gate.server";
import { assignedCurrentOrders } from "./jobs.server";

import { evidenceFields, stageFor, type Evidence } from "./stages";
import sharp from "sharp";

async function parseBatch(request: Request, status: string) {
  const filePart = unstable_createMemoryUploadHandler({
    maxPartSize: maxFileSize,
  });
  const field = unstable_createMemoryUploadHandler({ maxPartSize: 1024 });
  let count = 0,
    size = 0;
  const form = await unstable_parseMultipartFormData(request, async (part) => {
    if (++count > maxFiles * 2 + 1) throw new Error();
    if (part.filename === undefined) return field(part);
    if (part.name !== "files") throw new Error();
    const file = await filePart(part);
    if (!file || typeof file === "string") throw new Error();
    size += file.size;
    if (size > maxBatchSize) throw new Error();
    return file;
  });
  const files = form
    .getAll("files")
    .filter((file): file is File => typeof file !== "string");
  const tagLists = form.getAll("tags");
  if (
    form.get("intent") !== "upload-documents" ||
    files.length !== tagLists.length
  )
    throw new Error();
  const error = checkDocuments(files);
  if (error) return { error };
  const batch = [];
  for (const [index, file] of files.entries()) {
    const tags: unknown = JSON.parse(String(tagLists[index]));
    if (
      !Array.isArray(tags) ||
      !tags.every((tag) => documentTags.includes(tag))
    )
      return { error: "Choose tags from the list." };
    const contentType = documentType(file.name)!;
    const head = Buffer.from(await file.slice(0, 12).arrayBuffer());
    const valid = {
      "application/pdf": head.toString("latin1", 0, 5) === "%PDF-",
      "image/png": head.toString("hex", 0, 8) === "89504e470d0a1a0a",
      "image/jpeg": head.toString("hex", 0, 3) === "ffd8ff",
      "image/webp":
        head.toString("latin1", 0, 4) === "RIFF" &&
        head.toString("latin1", 8, 12) === "WEBP",
    };
    if (!valid[contentType])
      return { error: file.name + " does not match its file type." };
    const matches =
      stageFor(status)?.required.filter((key) =>
        tags.includes(evidenceFields[key].label),
      ) ?? [];
    if (matches.length > 1)
      return { error: "Use a separate file for each required item." };
    const proof = matches[0];
    if (
      proof &&
      evidenceFields[proof].photo &&
      !contentType.startsWith("image/")
    )
      return {
        error: "Choose a photo for " + evidenceFields[proof].label + ".",
      };
    if (proof && contentType.startsWith("image/")) {
      const validImage = await sharp(Buffer.from(await file.arrayBuffer()))
        .resize(1, 1)
        .toBuffer()
        .catch(() => null);
      if (!validImage)
        return {
          error: "This photo could not be read. Choose a different image.",
        };
    }
    batch.push({ file, contentType, proof, tags: [...new Set<string>(tags)] });
  }
  return { batch };
}

export async function uploadJobDocuments(
  actor: VendorActor,
  orderNumber: string,
  request: Request,
  headers: Headers,
) {
  const scope = and(
    assignedCurrentOrders(actor),
    eq(orders.orderNumber, orderNumber),
  );
  const rows = await db
    .select({
      id: orders.id,
      vendorAccountId: orders.vendorAccountId,
      status: orders.status,
    })
    .from(orders)
    .where(scope);
  const order = rows[0];
  if (
    rows.length !== 1 ||
    !order.vendorAccountId ||
    !authorize(actor, "vendor.file.upload", {
      type: "vendor-job",
      id: orderNumber,
      vendorAccountId: order.vendorAccountId,
    }).allowed
  )
    notFound(headers);
  const fail = (error: string, status = 400) =>
    json({ error }, { status, headers });
  const parsed = await parseBatch(request, order.status).catch((error) => ({
    error:
      error instanceof MaxPartSizeExceededError
        ? "Each file must be 10 MB or smaller."
        : "Choose up to 10 files totaling 25 MB or less.",
  }));
  if (!("batch" in parsed) || !parsed.batch) return fail(parsed.error);
  const uploaded: {
    stored: UploadResult;
    originalFileName: string;
    tags: string[];
    proof?: Evidence;
  }[] = [];
  try {
    for (const { file, contentType, tags, proof } of parsed.batch) {
      const id = crypto.randomUUID();
      const ext = file.name.split(".").pop()!.toLowerCase();
      const fileName =
        proof && contentType.startsWith("image/")
          ? [
              orderNumber.replace(/[^a-zA-Z0-9_-]/g, "-"),
              evidenceFields[proof].label.toLowerCase().replaceAll(" ", "-"),
              id.slice(0, 8),
            ].join("-") +
            "." +
            ext
          : file.name;
      const stored = await uploadFile({
        key: `vendor-uploads/${order.id}/${id}.${ext}`,
        buffer: Buffer.from(await file.arrayBuffer()),
        fileName,
        contentType,
      });
      uploaded.push({ stored, originalFileName: file.name, tags, proof });
    }
    // Storage can be slow. Recheck the assignment under lock before publishing the batch.
    await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ id: orders.id })
        .from(orders)
        .where(
          and(scope, eq(orders.id, order.id), eq(orders.status, order.status)),
        )
        .for("update");
      if (!current) notFound(headers);
      for (const { stored, originalFileName, tags, proof } of uploaded) {
        const [file] = await tx
          .insert(attachments)
          .values({
            s3Bucket: stored.bucket,
            s3Key: stored.key,
            fileName: stored.fileName,
            contentType: stored.contentType,
            fileSize: stored.size,
            source: "user_upload",
          })
          .returning({ id: attachments.id });
        await tx
          .insert(orderAttachments)
          .values({ orderId: order.id, attachmentId: file.id });
        await createEvent(
          {
            entityType: "order",
            entityId: String(order.id),
            eventCategory: "document",
            eventType: "vendor_document_uploaded",
            title: "Vendor uploaded " + stored.fileName,
            description: tags.join(", "),
            userId: actor.userId,
            metadata: {
              vendorAccountId: actor.vendorAccountId,
              attachmentId: file.id,
              originalFileName,
              tags,
              proof,
            },
          },
          tx,
        );
      }
    });
  } catch (error) {
    const cleanup = await Promise.allSettled(
      uploaded.map(({ stored }) => deleteFile(stored.key)),
    );
    if (cleanup.some((r) => r.status === "rejected"))
      console.error("Vendor upload cleanup failed for order", order.id);
    if (error instanceof Response) throw error;
    return fail("The upload failed. Please try again.", 502);
  }
  return json({ uploaded: uploaded.length }, { headers });
}
