import { json, type ActionFunctionArgs } from "@remix-run/node";
import { isSameOriginPost } from "~/lib/route-actions/origin.server";
import { requireVendorPortal } from "~/lib/vendor-portal/gate.server";
import { submitFeedback } from "~/lib/vendor-portal/feedback.server";

export async function action({ request, params }: ActionFunctionArgs) {
  const { actor, source, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  if (request.method !== "POST") {
    headers.set("Allow", "POST");
    return json({ error: "Use POST." }, { status: 405, headers });
  }
  if (!isSameOriginPost(request))
    return json({ error: "Invalid origin." }, { status: 403, headers });

  const form = await request.formData().catch(() => null);
  if (!form) return json({ error: "Invalid form." }, { status: 400, headers });
  const result = await submitFeedback(
    actor,
    source,
    params.orderNumber ?? "",
    form,
  );
  const status = "error" in result ? 409 : "errors" in result ? 400 : 200;
  return json(result, { status, headers });
}
