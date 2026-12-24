import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireVendorPortal } from "~/lib/vendor-portal/gate.server";
import { jobFile } from "~/lib/vendor-portal/files.server";
import { jobDocument } from "~/lib/vendor-portal/details.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  if (params.orderNumber && params.fileId?.startsWith("document-")) {
    return jobDocument(
      actor,
      headers,
      params.orderNumber,
      params.fileId.slice("document-".length),
      new URL(request.url).searchParams.get("view") === "1",
    );
  }
  return jobFile(actor, headers, params.orderNumber, params.fileId);
}
