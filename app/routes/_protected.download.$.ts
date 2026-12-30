import type { LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { requireStaff } from "~/lib/auth.server";
import { assertAuthorized } from "~/lib/authorization/authorize";
import { isUuid } from "~/lib/organizations/types";
import { downloadAccess } from "~/lib/authorization/downloads";
import { downloadFromS3, extractS3Key, isMissingObjectError } from "~/lib/s3.server";
import { getAttachment } from "~/lib/attachments";
import { getPartWithAttachments, getPartMeshUrl } from "~/lib/parts";
import { getQuotePartWithAttachments } from "~/lib/quoteParts";
import { getOriginalFilename } from "~/lib/file-download.server";
import { downloadQuoteFiles } from "~/lib/downloadQuoteFiles";
import { getCustomersByIds } from "~/lib/customers";
import { getVendorsByIds } from "~/lib/vendors";
import {
  toExportCustomer,
  toExportVendor,
  customersToCSV,
  vendorsToCSV,
  customersTemplateCSV,
  vendorsTemplateCSV,
  toExportJSON,
  type ExportCustomer,
  type ExportVendor,
} from "~/lib/bulk-export";
import { createEvent } from "~/lib/events";

/**
 * Unified download resource route.
 *
 * URL patterns:
 *   /download/attachment/{id}           – Attachment by ID
 *   /download/part/{partId}             – Part CAD file
 *   /download/quote-part/{quotePartId}  – Quote part CAD file
 *   /download/quote/{quoteId}           – Quote bundle ZIP
 *   /download/mesh/{partId}             – Part mesh URL (JSON)
 *   /download/export-customers         – Bulk export customers (query: ids, format) – Admin/Dev only
 *   /download/export-vendors            – Bulk export vendors (query: ids, format) – Admin/Dev only
 *
 * Query parameters:
 *   ?inline  – Let the browser render the file (used by FileViewerModal), if its
 *              type is on the safe list. Anything else stays a download.
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, user, userDetails } = await requireStaff(request);

  const path = params["*"];
  if (!path) {
    throw new Response("Download path required", { status: 400 });
  }

  const url = new URL(request.url);
  const inline = url.searchParams.has("inline");

  const [type, ...rest] = path.split("/");
  const id = rest.join("/");

  // The access map is the only way to reach a handler: authorize before any
  // lookup or file fetch, and reject types it does not know.
  const access = downloadAccess(type, id);
  if (!access) {
    throw new Response(`Unknown download type: ${type}`, { status: 400 });
  }
  assertAuthorized(actor, access.action, access.resource);

  if (type === "export-customers" || type === "export-vendors") {
    const idsParam = url.searchParams.get("ids");
    const format = url.searchParams.get("format") ?? "csv";
    if (!idsParam || !["csv", "json"].includes(format)) {
      return new Response("Missing or invalid ids or format (use ids=1,2,3&format=csv|json)", {
        status: 400,
      });
    }
    const isTemplate = idsParam.trim().toLowerCase() === "template";
    if (isTemplate) {
      if (format !== "csv") {
        return new Response("Template is only available as CSV", { status: 400 });
      }
      const templateBody =
        type === "export-customers" ? customersTemplateCSV() : vendorsTemplateCSV();
      const templateFilename =
        type === "export-customers"
          ? "customers-template.csv"
          : "vendors-template.csv";
      const buffer = Buffer.from(templateBody, "utf-8");
      return createDownloadResponse(buffer, templateFilename, "text/csv");
    }
    // Customer and vendor account uuids (ADR-0013).
    const ids = idsParam
      .split(",")
      .map((s) => s.trim())
      .filter((value) => isUuid(value));
    if (ids.length === 0) {
      return new Response("No valid IDs provided", { status: 400 });
    }
    try {
      if (type === "export-customers") {
        return await handleExportCustomers(ids, format, user?.id, user?.email ?? userDetails.name ?? undefined);
      }
      return await handleExportVendors(ids, format, user?.id, user?.email ?? userDetails.name ?? undefined);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Export failed";
      console.error("Bulk export error:", err);
      await createEvent({
        entityType: "system",
        entityId: "bulk_export",
        eventType: "bulk_export_error",
        eventCategory: "system",
        title: "Bulk export failed",
        description: errorMessage,
        metadata: { entityType: type, format, error: errorMessage, ids },
        userId: user?.id,
        userEmail: user?.email ?? userDetails.name ?? undefined,
      });
      return new Response(errorMessage, { status: 500 });
    }
  }

  if (!id) {
    throw new Response("Resource ID required", { status: 400 });
  }

  switch (type) {
    case "attachment":
      return handleAttachmentDownload(id, inline);
    case "part":
      return handlePartDownload(id);
    case "quote-part":
      return handleQuotePartDownload(id);
    case "quote":
      return handleQuoteBundleDownload(id);
    case "mesh":
      return handleMeshUrl(id);
    default:
      throw new Response(`Unknown download type: ${type}`, { status: 400 });
  }
}

async function handleExportCustomers(
  ids: string[],
  format: string,
  userId?: string,
  userEmail?: string
): Promise<Response> {
  const entities = await getCustomersByIds(ids);
  if (entities.length === 0) {
    const msg = "No customers found for the given IDs";
    console.error("Bulk export customers:", msg, { ids });
    await createEvent({
      entityType: "system",
      entityId: "bulk_export",
      eventType: "bulk_export_error",
      eventCategory: "system",
      title: "Bulk export failed",
      description: msg,
      metadata: { entityType: "customers", format, error: msg, ids },
      userId,
      userEmail,
    });
    return new Response(msg, { status: 404 });
  }
  await createEvent({
    entityType: "system",
    entityId: "bulk_export",
    eventType: "bulk_export_started",
    eventCategory: "system",
    title: "Bulk export started",
    description: `Exporting ${entities.length} customer(s) as ${format}`,
    metadata: { entityType: "customers", format, count: entities.length, ids },
    userId,
    userEmail,
  });
  const exportData: ExportCustomer[] = entities.map((r) => toExportCustomer(r));
  const filename = `customers-export-${new Date().toISOString().slice(0, 10)}.${format === "json" ? "json" : "csv"}`;
  if (format === "json") {
    const body = toExportJSON("customers", exportData);
    const buffer = Buffer.from(body, "utf-8");
    return createDownloadResponse(buffer, filename, "application/json");
  }
  const body = customersToCSV(exportData);
  const buffer = Buffer.from(body, "utf-8");
  return createDownloadResponse(buffer, filename, "text/csv");
}

async function handleExportVendors(
  ids: string[],
  format: string,
  userId?: string,
  userEmail?: string
): Promise<Response> {
  const entities = await getVendorsByIds(ids);
  if (entities.length === 0) {
    const msg = "No vendors found for the given IDs";
    console.error("Bulk export vendors:", msg, { ids });
    await createEvent({
      entityType: "system",
      entityId: "bulk_export",
      eventType: "bulk_export_error",
      eventCategory: "system",
      title: "Bulk export failed",
      description: msg,
      metadata: { entityType: "vendors", format, error: msg, ids },
      userId,
      userEmail,
    });
    return new Response(msg, { status: 404 });
  }
  await createEvent({
    entityType: "system",
    entityId: "bulk_export",
    eventType: "bulk_export_started",
    eventCategory: "system",
    title: "Bulk export started",
    description: `Exporting ${entities.length} vendor(s) as ${format}`,
    metadata: { entityType: "vendors", format, count: entities.length, ids },
    userId,
    userEmail,
  });
  const exportData: ExportVendor[] = entities.map((r) => toExportVendor(r));
  const filename = `vendors-export-${new Date().toISOString().slice(0, 10)}.${format === "json" ? "json" : "csv"}`;
  if (format === "json") {
    const body = toExportJSON("vendors", exportData);
    const buffer = Buffer.from(body, "utf-8");
    return createDownloadResponse(buffer, filename, "application/json");
  }
  const body = vendorsToCSV(exportData);
  const buffer = Buffer.from(body, "utf-8");
  return createDownloadResponse(buffer, filename, "text/csv");
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleAttachmentDownload(id: string, inline = false) {
  const attachment = await getAttachment(id);
  if (!attachment) {
    throw new Response("Attachment not found", { status: 404 });
  }

  const filename = await getOriginalFilename(
    attachment.s3Key,
    attachment.fileName
  );
  const buffer = await fetchStoredFile(attachment.s3Key);
  const resolvedFilename = filename || attachment.fileName || "download";

  if (!inline) {
    return createDownloadResponse(buffer, resolvedFilename, "application/octet-stream");
  }
  const inlineType = safeInlineType(attachment.contentType, resolvedFilename);
  if (inlineType) {
    return createDownloadResponse(buffer, resolvedFilename, inlineType, true);
  }
  // An <img> needs the type to show an SVG; opened by itself it is only a download.
  const isSvg = isSvgFile(attachment.contentType, resolvedFilename);
  return createDownloadResponse(
    buffer,
    resolvedFilename,
    isSvg ? SVG_TYPE : "application/octet-stream"
  );
}

async function handlePartDownload(partId: string) {
  const part = await getPartWithAttachments(partId);
  if (!part) {
    throw new Response("Part not found", { status: 404 });
  }
  if (!part.partFileUrl) {
    throw new Response("Part has no file", { status: 404 });
  }

  const attachmentFilename = part.models?.find(
    (m) => m.attachment.s3Key === extractS3Key(part.partFileUrl!)
  )?.attachment?.fileName;

  const filename = await getOriginalFilename(
    part.partFileUrl,
    attachmentFilename
  );
  const buffer = await fetchStoredFile(part.partFileUrl);

  return createDownloadResponse(
    buffer,
    filename || "download.step",
    "application/octet-stream"
  );
}

async function handleQuotePartDownload(quotePartId: string) {
  const quotePart = await getQuotePartWithAttachments(quotePartId);
  if (!quotePart) {
    throw new Response("Quote part not found", { status: 404 });
  }
  if (!quotePart.partFileUrl) {
    throw new Response("Quote part has no file", { status: 404 });
  }

  const attachmentFilename = quotePart.drawings?.find(
    (d) => d.attachment.s3Key === extractS3Key(quotePart.partFileUrl!)
  )?.attachment?.fileName;

  const filename = await getOriginalFilename(
    quotePart.partFileUrl,
    attachmentFilename
  );
  const buffer = await fetchStoredFile(quotePart.partFileUrl);

  return createDownloadResponse(
    buffer,
    filename || "download.step",
    "application/octet-stream"
  );
}

async function handleQuoteBundleDownload(quoteId: string) {
  if (!/^\d+$/.test(quoteId)) {
    throw new Response("Invalid quote ID", { status: 400 });
  }
  const bundle = await downloadQuoteFiles(Number(quoteId));
  if ("error" in bundle) {
    throw new Response(bundle.error, { status: bundle.status });
  }

  return createDownloadResponse(bundle.buffer, bundle.filename, "application/zip");
}

async function handleMeshUrl(partId: string) {
  const result = await getPartMeshUrl(partId);

  if ("error" in result) {
    const statusCode =
      result.error === "Part not found" || result.error === "Part has no mesh file"
        ? 404
        : 500;
    return json({ error: result.error }, { status: statusCode });
  }

  return json({ url: result.url });
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

async function fetchStoredFile(keyOrUrl: string): Promise<Buffer> {
  try {
    return await downloadFromS3(keyOrUrl);
  } catch (error) {
    if (!isMissingObjectError(error)) throw error;
    console.error(`Stored file is missing: ${keyOrUrl}`);
    throw new Response("This file is no longer in storage. Upload it again to replace it.", {
      status: 404,
    });
  }
}

/**
 * The simple filename= parameter is a literal quoted string, so only quotes and
 * backslashes are escaped there. Names it cannot carry exactly also get the
 * RFC 5987 form, which browsers prefer.
 */
function contentDisposition(filename: string, inline: boolean): string {
  const name = filename.replace(/[\p{Cc}\p{Cs}]/gu, "_") || "download";
  const quoted = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "\\$&");
  const header = `${inline ? "inline" : "attachment"}; filename="${quoted}"`;
  if (!/[^\x20-\x7e]|%[0-9a-f]{2}/i.test(name)) return header;
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${header}; filename*=UTF-8''${encoded}`;
}

function createDownloadResponse(
  buffer: Buffer,
  filename: string,
  contentType: string,
  inline = false
): Response {
  return new Response(new Uint8Array(buffer), {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": contentDisposition(filename, inline),
      "Content-Length": buffer.length.toString(),
      "Cache-Control": "private, no-cache",
      // Uploads must never run as a page on this origin, whatever they claim to be.
      "X-Content-Type-Options": "nosniff",
      ...(contentType === SVG_TYPE ? { "Content-Security-Policy": "sandbox" } : {}),
    },
  });
}

const SVG_TYPE = "image/svg+xml";

/** Types a browser shows without running anything, and the extensions they go by. */
const SAFE_INLINE_TYPES: Record<string, string[]> = {
  "application/pdf": ["pdf"],
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "image/bmp": ["bmp"],
  "image/x-icon": ["ico"],
  "video/mp4": ["mp4"],
  "video/webm": ["webm"],
  "video/ogg": ["ogg"],
  "video/quicktime": ["mov"],
  "video/x-msvideo": ["avi"],
  "video/x-matroska": ["mkv"],
  "audio/mpeg": ["mp3"],
  "audio/wav": ["wav"],
  "audio/ogg": [],
  "audio/aac": ["aac"],
  "audio/mp4": ["m4a"],
  "audio/flac": ["flac"],
  "text/plain": ["txt"],
};
const TYPE_ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
  "audio/mp3": "audio/mpeg",
  "audio/wave": "audio/wav",
};

function baseType(contentType: string | null): string {
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  return TYPE_ALIASES[type] ?? type;
}

const extensionOf = (filename: string) => filename.split(".").pop()?.toLowerCase() ?? "";

/** The uploader chose the stored type, so it only counts when it is on the safe list. */
function safeInlineType(storedType: string | null, filename: string): string | null {
  const type = baseType(storedType);
  if (Object.hasOwn(SAFE_INLINE_TYPES, type)) return type;
  const extension = extensionOf(filename);
  const byName = Object.entries(SAFE_INLINE_TYPES).find(([, extensions]) => extensions.includes(extension));
  return byName?.[0] ?? null;
}

function isSvgFile(storedType: string | null, filename: string): boolean {
  return baseType(storedType) === SVG_TYPE || extensionOf(filename) === "svg";
}
