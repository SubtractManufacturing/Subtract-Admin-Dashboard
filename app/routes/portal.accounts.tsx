import { json, redirect, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { ChevronRight } from "lucide-react";
import { PortalPage } from "~/components/portal/PortalPage";
import { accountHome, requirePortalIdentity } from "~/lib/portal/auth.server";

export const meta = () => [{ title: "Accounts · Subtract portal" }];

export async function loader({ request }: LoaderFunctionArgs) {
  const { memberships, headers } = await requirePortalIdentity(request);
  if (memberships.length === 1) throw redirect(accountHome(memberships[0]), { headers });
  return json(
    memberships.map((membership) => ({
      ...membership,
      href: accountHome(membership),
    })),
    { headers },
  );
}

export default function PortalAccounts() {
  const accounts = useLoaderData<typeof loader>();
  return (
    <PortalPage title="Choose an account" signedIn>
      <ul className="grid gap-3">
        {accounts.map(({ accountId, name, type, href }) => (
          <li key={accountId}>
            {/* A full page load drops the previous account's data. */}
            <a
              href={href}
              className="flex items-center justify-between gap-3 rounded-lg border border-[var(--edge)] p-4 hover:bg-[var(--soft)]"
            >
              <span className="min-w-0">
                <strong className="block break-words">{name}</strong>
                <span className="text-[15px] capitalize text-[color:var(--muted)]">
                  {type}
                </span>
              </span>
              <ChevronRight size={18} className="shrink-0" aria-hidden />
            </a>
          </li>
        ))}
      </ul>
    </PortalPage>
  );
}
