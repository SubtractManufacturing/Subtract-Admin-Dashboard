import { redirect, type LoaderFunctionArgs } from "@remix-run/node";
import { requireStaff } from "~/lib/auth.server";

/** Portal Access moved under Users. Keep old links and bookmarks working. */
export async function loader({ request }: LoaderFunctionArgs) {
  const { headers } = await requireStaff(request);
  const { pathname, search } = new URL(request.url);
  const path = pathname.replace(/^\/admin\/portal-access/, "");
  throw redirect("/admin/users/portal" + path + search, { headers });
}
