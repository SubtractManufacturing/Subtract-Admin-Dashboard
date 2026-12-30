import { redirect, type LoaderFunctionArgs } from "@remix-run/node";
import { requirePortalHost } from "~/lib/portal/readiness.server";

export async function loader({ request }: LoaderFunctionArgs) {
  await requirePortalHost(request);
  return redirect("/portal/accounts");
}
