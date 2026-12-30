import { requireTraffic } from "~/lib/organizations/gate.server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";

import { refusePortalHost } from "~/lib/portal/origin.server";
import { sendRfqImportJob } from "~/lib/queue/producer.server";
import {
  getRfqWebhookSecret,
  isRfqIntakeEnabled,
} from "~/lib/rfq-intake/storage.server";
import { handleRfqWebhook } from "~/lib/rfq-intake/webhook.server";

export async function action({ request }: ActionFunctionArgs) {
  refusePortalHost(request);
  await requireTraffic();
  const enabled = isRfqIntakeEnabled();
  return handleRfqWebhook(request, {
    enabled,
    secret: enabled ? getRfqWebhookSecret() : "",
    async enqueue(receiptKey) {
      await sendRfqImportJob({ receiptKey });
      console.log(
        `[RFQ Intake] ${JSON.stringify({ event: "webhook_accepted", receiptKey })}`,
      );
    },
  });
}

export function loader({ request }: LoaderFunctionArgs) {
  refusePortalHost(request);
  return new Response("Method not allowed", { status: 405 });
}
