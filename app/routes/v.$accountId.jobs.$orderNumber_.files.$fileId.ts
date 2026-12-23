import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireVendorPortal } from "~/lib/vendor-portal/gate.server";
import { jobFile } from "~/lib/vendor-portal/files.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  return jobFile(actor, headers, params.orderNumber, params.fileId);
}
