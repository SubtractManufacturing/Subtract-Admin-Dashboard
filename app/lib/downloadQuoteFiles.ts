import { db } from "./db";
import { quotes, quoteParts, quotePartDrawings, attachments } from "./db/schema";
import { eq, and } from "drizzle-orm";
import { downloadFromS3, extractS3Key, isMissingObjectError } from "./s3.server";
import { quotePartUsesPlaceholderCad } from "./quote-part-assets.server";
import archiver from "archiver";

interface FileToZip {
  buffer: Buffer;
  path: string;
}

/** The extension of a file name or key with its dot, or an empty string. */
function extensionOf(name: string): string {
  return name.match(/\.[^./]+$/)?.[0] ?? "";
}

/** A name that stays in its folder and that Windows, macOS and Linux can all create. */
function safeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const safe = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/[. ]+$/, "").trim();
  return safe || "file";
}

/** Returns a function that adds " (2)", " (3)" ... to names it has already given out. */
function uniqueNames() {
  const taken = new Set<string>();
  return (name: string): string => {
    const extension = extensionOf(name);
    const base = name.slice(0, name.length - extension.length);
    let candidate = name;
    // Windows and macOS treat names that differ only in case as the same file.
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${base} (${n})${extension}`;
    taken.add(candidate.toLowerCase());
    return candidate;
  };
}

export async function downloadQuoteFiles(
  quoteId: number,
): Promise<{ buffer: Buffer; filename: string } | { error: string; status: number }> {
  // Get the quote
  const [quote] =
    quoteId <= 2_147_483_647 // The largest id the column can hold
      ? await db
          .select()
          .from(quotes)
          .where(eq(quotes.id, quoteId))
          .limit(1)
      : [];

  if (!quote) {
    return { error: "Quote not found", status: 404 };
  }

  // Get all parts for this quote
  const parts = await db
    .select()
    .from(quoteParts)
    .where(
      and(
        eq(quoteParts.quoteId, quoteId),
        eq(quoteParts.isArchived, false),
      ),
    )
    .orderBy(quoteParts.createdAt);

  // Get all drawings for these parts
  const partIds = parts.map((p) => p.id);

  // Get quote part drawings with their attachments
  const drawingsData: Array<{
    quotePartId: string;
    attachment: typeof attachments.$inferSelect;
  }> = [];

  for (const partId of partIds) {
    const drawings = await db
      .select()
      .from(quotePartDrawings)
      .innerJoin(attachments, eq(quotePartDrawings.attachmentId, attachments.id))
      .where(eq(quotePartDrawings.quotePartId, partId));

    for (const drawing of drawings) {
      drawingsData.push({
        quotePartId: partId,
        attachment: drawing.attachments,
      });
    }
  }

  // Decide every name first, so that two entries never share a path
  const planned: Array<{ source: string; path: string }> = [];
  const folderNames = uniqueNames();

  for (const part of parts) {
    // Create a clean folder name for each part
    const partFolder = folderNames(
      (part.partName || part.partNumber || "Unnamed Part").replace(/[^a-zA-Z0-9-_ ]/g, "_"),
    );

    // Real CAD only — never zip the Settings placeholder preview
    if (
      part.partFileUrl &&
      !quotePartUsesPlaceholderCad(part.specifications)
    ) {
      // Part name as filename, with the extension of the stored file
      const extension = extensionOf(extractS3Key(part.partFileUrl)) || ".step";
      planned.push({
        source: part.partFileUrl,
        path: `${partFolder}/${safeFileName(`${part.partName || part.partNumber}${extension}`)}`,
      });
    }

    // Note: We don't include part.partMeshUrl (GLB/STL files) - those are only for web preview

    const drawingNames = uniqueNames();
    for (const { quotePartId, attachment } of drawingsData) {
      if (quotePartId !== part.id || !attachment.s3Key) continue;
      const fileName = attachment.fileName || attachment.s3Key.split("/").pop() || "drawing";
      planned.push({
        source: attachment.s3Key,
        path: `${partFolder}/drawings/${drawingNames(safeFileName(fileName))}`,
      });
    }
  }

  if (planned.length === 0) {
    return { error: "This quote has no files to download", status: 404 };
  }

  const missing: string[] = [];
  let filesToZip: FileToZip[];
  try {
    const fetched = await Promise.all(
      planned.map(async ({ source, path }): Promise<FileToZip | null> => {
        try {
          return { buffer: await downloadFromS3(source), path };
        } catch (error) {
          if (!isMissingObjectError(error)) throw error;
          console.error(`[downloadQuoteFiles] Missing in storage: ${source}`);
          missing.push(path);
          return null;
        }
      }),
    );
    filesToZip = fetched.filter((file) => file !== null);
  } catch (error) {
    console.error("[downloadQuoteFiles] Storage error:", error);
    return { error: "The quote's files could not be fetched from storage. Try again in a moment.", status: 502 };
  }

  if (missing.length > 0) {
    filesToZip.unshift({
      path: "MISSING FILES.txt",
      buffer: Buffer.from(
        `These files are no longer in storage and are not in this download:\r\n\r\n${missing.sort().join("\r\n")}\r\n`,
      ),
    });
  }

  // Create archive
  const archive = archiver("zip", {
    zlib: { level: 9 },
  });

  // Collect output - listen directly to archive, not a wrapper stream
  const chunks: Buffer[] = [];

  archive.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });

  archive.on("warning", (err) => {
    console.warn("[downloadQuoteFiles] Archive warning:", err);
  });

  archive.on("error", (err) => {
    console.error("[downloadQuoteFiles] Archive error:", err);
    throw err;
  });

  const archiveFinished = new Promise<void>((resolve, reject) => {
    archive.on("end", () => resolve());
    archive.on("error", reject);
  });

  // Add all files to archive
  for (const file of filesToZip) {
    archive.append(file.buffer, { name: file.path });
  }

  // Finalize the archive
  archive.finalize();

  // Wait for archive to complete
  await archiveFinished;

  // Combine all chunks
  const zipBuffer = Buffer.concat(chunks);

  return {
    buffer: zipBuffer,
    filename: `Quote-${quote.quoteNumber}-Files.zip`,
  };
}
