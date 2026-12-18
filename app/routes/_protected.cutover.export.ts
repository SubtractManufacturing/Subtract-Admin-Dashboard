import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireAuth, withAuthHeaders } from "~/lib/auth.server";
import { assertAuthorized } from "~/lib/authorization/authorize";
import {
  exportReviews,
  TransferError,
} from "~/lib/organizations/transfer.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { actor, headers } = await requireAuth(request);
  assertAuthorized(actor, "cutover.transfer");
  headers.set("Cache-Control", "private, no-store");
  try {
    const file = await exportReviews(
      new URL(request.url).searchParams.get("target") ?? "",
    );
    return withAuthHeaders(
      new Response(new Uint8Array(file), {
        headers: {
          "Content-Disposition":
            'attachment; filename="shadow-reviews.cutover"',
          "Content-Type": "application/octet-stream",
        },
      }),
      headers,
    );
  } catch (error) {
    return withAuthHeaders(
      new Response(
        error instanceof TransferError
          ? error.message
          : "Unable to export. Verify the transfer key and Shadow state.",
        { status: 409 },
      ),
      headers,
    );
  }
}
