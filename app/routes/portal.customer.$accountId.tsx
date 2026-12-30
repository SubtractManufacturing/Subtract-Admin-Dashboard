import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { PortalPage } from "~/components/portal/PortalPage";
import { requirePortalIdentity } from "~/lib/portal/auth.server";

export const meta = () => [{ title: "Customer account · Subtract portal" }];

// Placeholder. It loads the account name only and grants no quoting, ordering
// or payment permission.
export async function loader({ request, params }: LoaderFunctionArgs) {
  const { memberships, headers } = await requirePortalIdentity(request);
  const account = memberships.find(
    ({ accountId, type }) => type === "customer" && accountId === params.accountId,
  );
  if (!account) throw new Response("Not found", { status: 404, headers });
  return json({ name: account.name }, { headers });
}

export default function CustomerAccount() {
  const { name } = useLoaderData<typeof loader>();
  return (
    <PortalPage title={name} signedIn>
      <p>
        Your customer account is active. Orders and documents are not available in the
        portal yet.
      </p>
      <p>Contact Subtract for quotes, orders and invoices.</p>
    </PortalPage>
  );
}
