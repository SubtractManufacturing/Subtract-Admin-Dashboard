import { ActionFunctionArgs, redirect } from "@remix-run/node";
import { createServerClient, signOut } from "~/lib/supabase.server";
import { withAuthHeaders } from "~/lib/auth.server";

export async function action({ request }: ActionFunctionArgs) {
  const { supabase, headers } = createServerClient(request);
  
  // Sign out the user
  await signOut(request, { supabase, headers });
  
  return withAuthHeaders(redirect("/login"), headers);
}

export async function loader() {
  // Redirect to login if someone tries to GET /logout
  return redirect("/login");
}