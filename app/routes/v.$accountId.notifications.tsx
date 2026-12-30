import {
  json,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import { Form, Link, useLoaderData } from "@remix-run/react";
import { Shell, useReservationRefresh } from "~/components/vendor-portal/shell";
import { inShop } from "~/lib/vendor-portal/access.server";
import { notFound, requireVendorPortal } from "~/lib/vendor-portal/gate.server";
import { listUpdates, markRead } from "~/lib/vendor-portal/updates.server";
import { isShopPost } from "~/lib/vendor-portal/write-origin.server";
export {
  links,
  headers,
  ErrorBoundary,
} from "~/components/vendor-portal/shell";

export const meta = () => [{ title: "Notifications · Subtract" }];

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, vendor, source, profile, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  const updates = await inShop(actor, () => listUpdates(actor));
  return json({ vendor, source, profile, updates }, { headers });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const { actor, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  if (!isShopPost(request)) notFound(headers);
  const id = (await request.formData()).get("markRead");
  if (typeof id !== "string") notFound(headers);
  await markRead(actor, id);
  return json({ ok: true }, { headers });
}

const labels = {
  approved: "Dibs approved",
  denied: "Dibs denied",
  question: "Clarification requested",
  problem: "Problem reported",
  delay: "Delay reported",
};

export default function Notifications() {
  const { vendor, source, profile, updates } = useLoaderData<typeof loader>();
  useReservationRefresh(true);
  return (
    <Shell
      vendor={vendor}
      source={source}
      profile={profile}
      view="notifications"
      unread={updates.filter((item) => item.unread).length}
    >
      <div className="bar">
        <h1>Notifications</h1>
      </div>
      <ul className="job-updates">
        {updates.length === 0 && <li>No notifications yet.</li>}
        {updates.map((item) => (
          <li key={item.id} data-unread={item.unread}>
            <div className="flex flex-wrap justify-between gap-2">
              <h2>
                {item.assigned ? (
                  <Link
                    to={
                      "/v/" +
                      vendor.id +
                      "/jobs/" +
                      encodeURIComponent(item.orderNumber)
                    }
                  >
                    {item.orderNumber}
                  </Link>
                ) : (
                  item.orderNumber
                )}{" "}
                · {labels[item.kind]}
              </h2>
              <time dateTime={item.time}>
                {new Date(item.time).toLocaleDateString("en-US", {
                  timeZone: "America/New_York",
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })}
              </time>
            </div>
            {item.kind === "approved" && item.assigned && (
              <p>Your purchase order is in the job’s Documents section.</p>
            )}
            {item.message && (
              <p>
                <strong>Your shop</strong> · {item.message}
              </p>
            )}
            {item.reply ? (
              <p>
                <strong>Subtract</strong> · {item.reply}
              </p>
            ) : (
              item.message && <small>Awaiting reply</small>
            )}
            {item.unread && (
              <Form method="post">
                <button name="markRead" value={item.id}>
                  Mark as read
                </button>
              </Form>
            )}
          </li>
        ))}
      </ul>
    </Shell>
  );
}
