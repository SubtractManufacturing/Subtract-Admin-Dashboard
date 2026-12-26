import { json, type ActionFunctionArgs } from "@remix-run/node";
import { requireStaff, withAuthHeaders } from "~/lib/auth.server";
import { sendMockJob } from "~/lib/queue/producer.server";
import type { MockJobPayload } from "~/lib/queue/types";

// TEMPORARY: Smoke test endpoint for verifying PG Boss queue pipeline.
// Remove this route once queue infrastructure is confirmed working. For Dev only.
export async function action({ request }: ActionFunctionArgs) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, { status: 405 });
  }

  const { userDetails, headers } = await requireStaff(request);
  if (userDetails.role !== "Dev") {
    return withAuthHeaders(json({ error: "Forbidden" }, { status: 403 }), headers);
  }

  let message = "Hello from mock job endpoint";

  try {
    const body = await request.json();
    if (body?.message && typeof body.message === "string") {
      message = body.message;
    }
  } catch {
    // Ignore parse errors and keep the default message.
  }

  const payload: MockJobPayload = {
    message,
    triggeredAt: new Date().toISOString(),
  };

  const jobId = await sendMockJob(payload);
  console.log(`[Enqueue] Mock job queued: ${jobId}`);

  return withAuthHeaders(
    json({
      success: true,
      jobId,
      queue: "mock-job",
      enqueuedAt: payload.triggeredAt,
    }),
    headers,
  );
}
