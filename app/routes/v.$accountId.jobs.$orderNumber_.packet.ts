import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireVendorPortal, notFound } from "~/lib/vendor-portal/gate.server";
import { jobPacket } from "~/lib/vendor-portal/packet.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  if (!params.orderNumber) notFound(headers);
  return jobPacket(actor, headers, params.orderNumber, request.signal);
}
