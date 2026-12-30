import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireVendorPortal, notFound } from "~/lib/vendor-portal/gate.server";
import { jobPacket } from "~/lib/vendor-portal/packet.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const context = await requireVendorPortal(request, params.accountId);
  if (!params.orderNumber) notFound(context.headers);
  return jobPacket(context, params.orderNumber, request.signal);
}
