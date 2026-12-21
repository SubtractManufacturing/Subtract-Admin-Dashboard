import { and, eq } from "drizzle-orm";
import type { AttachmentOwner } from "../attachments";
import {
  accounts,
  customerAttachments,
  vendorAttachments,
  organizationAttachments,
} from "../db/schema";
import { switchAudit } from "./audit.server";
import type { Tx } from "./snapshot.server";
import { writeStage } from "./write-stage.server";

export async function changeAccountFile(
  tx: Tx,
  owner: AttachmentOwner,
  attachmentId: string,
  operation: "link" | "unlink",
  userId?: string,
) {
  const stage = await writeStage(tx);
  const { id, type, organizationId } = owner;
  const [account] = await tx
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.id, id),
        eq(accounts.type, type),
        eq(accounts.organizationId, organizationId),
      ),
    )
    .for("update");
  if (!account) throw new Error("Invalid account for attachment");
  const file = { organizationId, attachmentId };
  const linked = operation === "link";
  const rows = linked
    ? await tx
        .insert(organizationAttachments)
        .values(file)
        .onConflictDoNothing()
        .returning()
    : await tx
        .delete(organizationAttachments)
        .where(
          and(
            eq(organizationAttachments.organizationId, organizationId),
            eq(organizationAttachments.attachmentId, attachmentId),
          ),
        )
        .returning();
  if (stage === "unlocked") return;
  const legacyId = account.legacyCustomerId ?? account.legacyVendorId;
  if (!legacyId) throw new Error("Missing legacy attachment owner");
  const table = type === "customer" ? customerAttachments : vendorAttachments;
  const key =
    type === "customer"
      ? customerAttachments.customerId
      : vendorAttachments.vendorId;
  const legacy = linked
    ? type === "customer"
      ? await tx
          .insert(customerAttachments)
          .values({ customerId: legacyId, attachmentId })
          .onConflictDoNothing()
          .returning()
      : await tx
          .insert(vendorAttachments)
          .values({ vendorId: legacyId, attachmentId })
          .onConflictDoNothing()
          .returning()
    : await tx
        .delete(table)
        .where(and(eq(key, legacyId), eq(table.attachmentId, attachmentId)))
        .returning();
  if (legacy.length !== rows.length)
    throw new Error("Attachment links disagree");
  if (!rows.length) return;
  const evidence = { legacy: legacy[0], organization: rows[0] };
  await tx
    .insert(switchAudit)
    .values({
      actor: userId ?? "attachments",
      accountId: id,
      operation,
      request: file,
      before: linked ? {} : evidence,
      after: linked ? evidence : {},
    });
}
