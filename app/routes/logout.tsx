import { ActionFunctionArgs, LoaderFunctionArgs, redirect } from "@remix-run/node";
import { createServerClient } from "~/lib/supabase.server";
import { endStaffSession, withAuthHeaders } from "~/lib/auth.server";
import { refusePortalHost } from "~/lib/portal/origin.server";

export async function action({ request }: ActionFunctionArgs) {
  const session = createServerClient(request);
  await endStaffSession(session);
  return withAuthHeaders(redirect("/login"), session.headers);
}

export async function loader({ request }: LoaderFunctionArgs) {
  refusePortalHost(request);
  // Redirect to login if someone tries to GET /logout
  return redirect("/login");
}