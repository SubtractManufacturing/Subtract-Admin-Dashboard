import { once } from "node:events";
import { createReadStream, createWriteStream, type ReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createReadableStreamFromReadable } from "@remix-run/node";
import archiver from "archiver";
import { db } from "~/lib/db";
import { orders } from "~/lib/db/schema";
import { publishedExtras } from "./details.server";
import { inShop } from "./access.server";
import { notFound, type VendorActor } from "./gate.server";
import {
  canAccess,
  jobAccessColumns,
  loadJobs,
  visibleOrders,
} from "./jobs.server";
import {
  currentFiles,
  fileIdentity,
  readBytes,
  readJobFile,
} from "./files.server";
import {
  fileDetail,
  logPortalAccess,
  type PortalFileContext,
} from "./access-audit.server";
import type { VendorJob } from "./types";

function segment(value: string) {
  return (
    value
      .normalize("NFKD")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .slice(0, 64)
      .replace(/^-+|-+$/g, "") || "item"
  );
}

async function packetOrder(
  actor: VendorActor,
  orderNumber: string,
  headers: Headers,
) {
  const rows = await db
    .select({ ...jobAccessColumns, id: orders.id })
    .from(orders)
    .where(visibleOrders(actor, { orderNumber }));
  if (rows.length !== 1 || !canAccess(actor, rows[0], true)) notFound(headers);
  return rows[0].id;
}

function fileIds(part: VendorJob["parts"][number]) {
  const ids = part.files.map((file) => file.id);
  if (part.mesh) ids.push(part.mesh.id);
  if (part.thumbnailId) ids.push(part.thumbnailId);
  return ids;
}

const guide = `# Subtract job packet

Start with job.json. File paths are relative to this folder. Each numbered
folder represents one order line. Keep separate lines even when names match.
Quantity is in pieces. Shop pay is the total for the job in USD. Dates use
YYYY-MM-DD. Lead time is in business days. Null means unspecified.

Use CAD files and drawings for manufacturing. Meshes and thumbnails are
previews. If nda is true, keep this work off social media.
`;

export async function jobPacket(
  context: PortalFileContext,
  orderNumber: string,
  signal: AbortSignal,
) {
  const { actor, headers } = context;
  const { orderId, jobs } = await inShop(actor, async () => ({
    orderId: await packetOrder(actor, orderNumber, headers),
    jobs: await loadJobs(actor, { orderNumber }),
  }));
  if (jobs.length !== 1) notFound(headers);
  const job = jobs[0];
  const root = "Job-" + segment(orderNumber);
  // Finish the archive before sending headers. A failed source must never
  // produce a successful partial packet, and only one source is buffered at a time.
  const dir = await mkdtemp(join(tmpdir(), "vendor-packet-"));
  const path = join(dir, "packet.zip");
  const cleanup = () =>
    rm(dir, { recursive: true, force: true, maxRetries: 3 });
  const zip = archiver("zip", { zlib: { level: 4 } });
  const writing = pipeline(zip, createWriteStream(path, { mode: 0o600 }), {
    signal,
  });
  void writing.catch(() => undefined);
  const details: ReturnType<typeof fileDetail>[] = [];
  // Exact objects in the archive, by identity. Server-only.
  const sent = new Set<string>();
  let file: ReadStream | undefined;
  async function append(
    name: string,
    data: string | Buffer,
    detail = fileDetail(name),
  ) {
    signal.throwIfAborted();
    const entry = once(zip, "entry");
    zip.append(data, { name: root + "/" + name });
    await Promise.race([entry, writing]);
    details.push(detail);
  }
  try {
    const parts = [];
    for (const [index, part] of job.parts.entries()) {
      const line = index + 1;
      const folder = String(line).padStart(2, "0") + "-" + segment(part.name);
      const files = [];
      let drawing = 0;
      for (const id of fileIds(part)) {
        signal.throwIfAborted();
        const { kind, bytes, ext, detail, identity } = await readJobFile(
          actor,
          headers,
          orderNumber,
          id,
        );
        const path =
          folder +
          "/" +
          (kind === "drawing" ? "drawing-" + ++drawing : kind) +
          "." +
          ext;
        await append(path, bytes, detail);
        sent.add(identity);
        files.push({ kind, path });
      }
      const { name, quantity, material, finishing, tolerance } = part;
      const info = {
        line,
        folder,
        name,
        quantity,
        material,
        finishing,
        tolerance,
        files,
      };
      parts.push(info);
      if (!files.length)
        await append(
          folder + "/part.json",
          JSON.stringify(info, null, 2),
          fileDetail("line-" + line, "part.json"),
        );
    }
    const attachments = [];
    const extras = await inShop(actor, () => publishedExtras(orderId));
    for (const [index, extra] of extras.entries()) {
      const ext =
        /\.([a-z0-9]{1,10})$/i.exec(extra.name)?.[1]?.toLowerCase() ?? "bin";
      const path = `attachment-${index + 1}.${ext}`;
      await append(
        path,
        await readBytes(extra.key, headers),
        fileDetail("document-" + extra.id, extra.name),
      );
      sent.add(fileIdentity("document-" + extra.id, extra.key));
      attachments.push({ path });
    }
    await append("README.md", guide);
    await append(
      "job.json",
      JSON.stringify(
        {
          schemaVersion: 1,
          orderNumber,
          status: job.status,
          nda: job.nda,
          quantity: job.quantity,
          shopPay: job.vendorPay,
          currency: "USD",
          dueDate: job.dueDate,
          leadTimeBusinessDays: job.leadTime,
          parts,
          attachments,
        },
        null,
        2,
      ),
    );
    await Promise.all([zip.finalize(), writing]);
    const { size } = await stat(path);
    signal.throwIfAborted();
    // Building can take a while. Confirm the shop still has this job, and that
    // every file in the archive is still the current one.
    await logPortalAccess(
      context,
      orderNumber,
      "packet",
      details,
      async () => {
        if ((await packetOrder(actor, orderNumber, headers)) !== orderId)
          notFound(headers);
        const current = await currentFiles(actor, orderNumber);
        for (const { id, key } of await publishedExtras(orderId))
          current.add(fileIdentity("document-" + id, key));
        for (const identity of sent)
          if (!current.has(identity)) notFound(headers);
      },
      root + ".zip",
    );
    headers.set("Content-Length", String(size));
    headers.set("Content-Type", "application/zip");
    headers.set("Content-Disposition", `attachment; filename="${root}.zip"`);
    headers.set("X-Content-Type-Options", "nosniff");
    file = createReadStream(path, { signal });
    file.once(
      "close",
      () =>
        void cleanup().catch(() =>
          console.error("Could not remove temporary job packet"),
        ),
    );
    return new Response(createReadableStreamFromReadable(file), { headers });
  } catch (error) {
    file?.destroy();
    zip.destroy();
    await writing.catch(() => undefined);
    await cleanup();
    throw error;
  }
}
