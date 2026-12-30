import { ActionFunctionArgs, LoaderFunctionArgs, redirect } from "@remix-run/node";
import { createServerClient } from "~/lib/supabase.server";
import { withAuthHeaders } from "~/lib/auth.server";
import { refusePortalHost } from "~/lib/portal/origin.server";

export async function action({ request }: ActionFunctionArgs) {
  const { supabase, headers } = createServerClient(request);
  
  // Sign out the user
  await supabase.auth.signOut();
  
  return withAuthHeaders(redirect("/login"), headers);
}

export async function loader({ request }: LoaderFunctionArgs) {
  refusePortalHost(request);
  // Redirect to login if someone tries to GET /logout
  return redirect("/login");
}