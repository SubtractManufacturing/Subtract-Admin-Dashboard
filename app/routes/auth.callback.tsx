import { redirect, type LoaderFunctionArgs } from "@remix-run/node";
import { refusePortalHost } from "~/lib/portal/origin.server";

/**
 * Where Supabase's default email links land. They carry a session that cannot be
 * told apart from any other, so nothing here signs anyone in or accepts an
 * invitation. The page explains how to get a working link.
 */
export function loader({ request }: LoaderFunctionArgs) {
  refusePortalHost(request);
  return redirect("/setup-password");
}
