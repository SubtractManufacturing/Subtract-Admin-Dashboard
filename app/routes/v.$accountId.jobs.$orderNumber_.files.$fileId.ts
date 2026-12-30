import type { LoaderFunctionArgs } from "@remix-run/node";
import { notFound, requireVendorPortal } from "~/lib/vendor-portal/gate.server";
import { jobFile } from "~/lib/vendor-portal/files.server";
import { jobDocument } from "~/lib/vendor-portal/details.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const context = await requireVendorPortal(request, params.accountId);
  const { orderNumber, fileId } = params;
  if (!orderNumber || !fileId) notFound(context.headers);
  const view = new URL(request.url).searchParams.get("view") === "1";
  if (fileId.startsWith("document-")) {
    return jobDocument(
      context,
      orderNumber,
      fileId.slice("document-".length),
      view,
    );
  }
  return jobFile(context, orderNumber, fileId, view);
}
