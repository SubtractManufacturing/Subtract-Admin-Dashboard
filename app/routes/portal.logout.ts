import {
  redirect,
  redirectDocument,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import { endPortalSession } from "~/lib/portal/auth.server";
import { refuseForeignPost, safePortalPath } from "~/lib/portal/origin.server";
import { requirePortalHost } from "~/lib/portal/readiness.server";
import { createPortalClient } from "~/lib/portal/supabase.server";

export async function action({ request }: ActionFunctionArgs) {
  // Signing out must work during maintenance, without a valid session, and while
  // the permission check keeps the portal closed. It never uses the database.
  refuseForeignPost(request);
  const next = safePortalPath((await request.formData()).get("next"));
  const session = createPortalClient(request);
  await endPortalSession(session, "local");
  session.headers.set("Clear-Site-Data", '"cache"');
  return redirectDocument(next ?? "/portal/login", {
    status: 303,
    headers: session.headers,
  });
}

export async function loader({ request }: LoaderFunctionArgs) {
  await requirePortalHost(request);
  return redirect("/portal");
}
