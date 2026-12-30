import { db } from "~/lib/db";
import { portalAccessLogs } from "~/lib/db/schema";
import { inShop } from "./access.server";
import type { VendorActor } from "./gate.server";

type Access = typeof portalAccessLogs.$inferInsert;
export type PortalFileContext = {
  actor: VendorActor;
  headers: Headers;
};

// Only accept display names. Older records can contain a path or signed URL.
export function fileDetail(
  id: string,
  name?: string | null,
  version?: number | null,
) {
  return {
    id,
    name: name && !/[\\/:?#=]|\p{Cc}|%[0-9a-f]{2}/iu.test(name) ? name : id,
    ...(version == null ? {} : { version }),
  };
}

// Record issuance once the response is ready. A failed audit write must
// never prevent a download, and a successful one cannot prove receipt.
// This is the last step before the files are sent, after storage was read. The
// scope checks membership again and `confirm` checks the job and files. If
// either fails or can't be checked, this throws and nothing is served.
export async function logPortalAccess(
  { actor }: PortalFileContext,
  orderNumber: string,
  action: Access["action"],
  details: Access["details"],
  confirm: () => Promise<void>,
  fileName = details[0]?.name,
) {
  let confirmed = false;
  try {
    await inShop(actor, async () => {
      await confirm();
      confirmed = true;
      await db.insert(portalAccessLogs).values({
        userId: actor.userId,
        accountId: actor.vendorAccountId,
        source: actor.source,
        orderNumber,
        action,
        fileName,
        details,
      });
    });
  } catch (error) {
    if (!confirmed || error instanceof Response) throw error;
    // Driver errors can include query parameters.
    console.error("Could not record portal file access");
  }
}
