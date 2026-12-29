import {
  json,
  redirect,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import { useFetcher, useLoaderData } from "@remix-run/react";
import { useEffect, useRef } from "react";
import AdminPageHeader from "~/components/admin/PageHeader";
import { requireStaff, withAuthHeaders } from "~/lib/auth.server";
import {
  actionItemDiscordConfigured,
  saveActionItemDiscord,
  testActionItemDiscord,
} from "~/lib/action-item-discord.server";

async function requireSettingsAccess(request: Request) {
  const session = await requireStaff(request);
  const { role } = session.userDetails;
  if (role !== "Admin" && role !== "Dev") {
    throw withAuthHeaders(redirect("/"), session.headers);
  }
  return session;
}

export async function loader({ request }: LoaderFunctionArgs) {
  const { headers } = await requireSettingsAccess(request);
  return withAuthHeaders(
    json({ configured: await actionItemDiscordConfigured() }),
    headers,
  );
}

export async function action({ request }: ActionFunctionArgs) {
  const { headers, userDetails } = await requireSettingsAccess(request);
  if (
    request.method !== "POST" ||
    request.headers.get("Origin") !== new URL(request.url).origin
  )
    return withAuthHeaders(
      json({ ok: false, message: "Invalid request." }, { status: 403 }),
      headers,
    );
  const form = await request.formData();
  const intent = form.get("intent");
  const actor = userDetails.email ?? userDetails.id;
  const result =
    intent === "test"
      ? await testActionItemDiscord()
      : intent === "remove"
        ? await saveActionItemDiscord(null, actor)
        : intent === "save"
          ? await saveActionItemDiscord(
              String(form.get("webhookUrl") ?? ""),
              actor,
            )
          : { ok: false, message: "Unknown action." };
  return withAuthHeaders(
    json(result, { status: result.ok ? 200 : 400 }),
    headers,
  );
}

export default function ActionItemSettings() {
  const { configured } = useLoaderData<{ configured: boolean }>();
  const fetcher = useFetcher<{ ok: boolean; message: string }>();
  const input = useRef<HTMLInputElement>(null);
  const busy = fetcher.state !== "idle";
  useEffect(() => {
    if (fetcher.data?.ok && input.current) input.current.value = "";
  }, [fetcher.data]);
  return (
    <div className="px-6 py-8 lg:px-10 lg:py-10">
      <AdminPageHeader
        breadcrumbs={[
          { label: "Admin", href: "/admin" },
          { label: "Action Items" },
        ]}
      />
      <div className="mt-6 max-w-2xl space-y-5 text-sm text-gray-900 dark:text-white">
        <h1 className="text-xl font-semibold">Action Items</h1>
        <section className="space-y-4 rounded-xl border border-gray-200 bg-white p-6 dark:border-slate-700 dark:bg-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">Discord notifications</h2>
            <span
              className={
                configured
                  ? "text-green-700 dark:text-green-400"
                  : "text-gray-500 dark:text-gray-400"
              }
            >
              {configured ? "Enabled" : "Off"}
            </span>
          </div>
          <p className="text-gray-600 dark:text-gray-300">
            Send new Dibs requests, vendor reports, customer match reviews and
            RFQ import failures to a private staff channel. Use a different
            channel from the vendor Job Board.
          </p>
          <fetcher.Form method="post" className="space-y-2">
            <label className="block font-medium" htmlFor="discord-hook">
              {configured ? "Replace webhook URL" : "Discord webhook URL"}
            </label>
            <div className="flex flex-wrap gap-2">
              <input
                ref={input}
                id="discord-hook"
                type="password"
                autoComplete="off"
                required
                name="webhookUrl"
                placeholder="https://discord.com/api/webhooks/…"
                disabled={busy}
                className="min-w-0 flex-1 rounded-lg border border-gray-300 px-3 py-2 dark:border-slate-600 dark:bg-slate-900"
              />
              <button
                name="intent"
                value="save"
                disabled={busy}
                className="rounded-lg bg-blue-600 px-4 py-2 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                Save webhook
              </button>
            </div>
          </fetcher.Form>
          {configured && (
            <fetcher.Form method="post" className="flex flex-wrap gap-5">
              <button
                name="intent"
                value="test"
                disabled={busy}
                className="font-medium text-blue-700 hover:underline dark:text-blue-300"
              >
                Test saved webhook
              </button>
              <button
                name="intent"
                value="remove"
                disabled={busy}
                className="text-red-700 hover:underline dark:text-red-400"
              >
                Remove webhook
              </button>
            </fetcher.Form>
          )}
          {!busy && fetcher.data && (
            <p
              role={fetcher.data.ok ? "status" : "alert"}
              className={
                fetcher.data.ok
                  ? "text-green-700 dark:text-green-400"
                  : "text-red-700 dark:text-red-400"
              }
            >
              {fetcher.data.message}
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
