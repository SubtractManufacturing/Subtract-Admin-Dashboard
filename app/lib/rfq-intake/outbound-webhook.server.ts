import { randomUUID } from "node:crypto";

import {
  getDeveloperSetting,
  RFQ_INTAKE_SETTINGS,
  setDeveloperSetting,
} from "../developerSettings";
import {
  maskRfqWebhookUrl,
  validateRfqWebhookUrl,
  type RfqNotifier,
  type RfqTestWebhookEvent,
  type RfqWebhookEvent,
} from "./outbound-webhook";

type Fetcher = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * fetch refuses a URL holding a username or password, and quotes the whole URL
 * in its error. Send them as a Basic header instead.
 */
function splitUrlCredentials(url: string): {
  target: string;
  authorization?: { Authorization: string };
} {
  const parsed = new URL(url);
  if (!parsed.username && !parsed.password) return { target: url };
  const credentials = `${decodeUserinfo(parsed.username)}:${decodeUserinfo(parsed.password)}`;
  parsed.username = "";
  parsed.password = "";
  return {
    target: parsed.toString(),
    authorization: {
      Authorization: `Basic ${Buffer.from(credentials).toString("base64")}`,
    },
  };
}

function decodeUserinfo(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export async function deliverRfqWebhook(
  url: string,
  event: RfqWebhookEvent,
  fetcher: Fetcher = fetch,
): Promise<{ status: number; ok: boolean }> {
  const { target, authorization } = splitUrlCredentials(url);
  const response = await fetcher(target, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authorization },
    body: JSON.stringify(event),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  const redirected =
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400);
  return { status: response.status, ok: response.ok && !redirected };
}

export async function getRfqWebhookSetting() {
  const url =
    (await getDeveloperSetting(RFQ_INTAKE_SETTINGS.OUTBOUND_WEBHOOK_URL)) ?? "";
  return {
    configured: Boolean(url),
    maskedUrl: maskRfqWebhookUrl(url),
  };
}

export async function saveRfqWebhookSetting(
  rawUrl: string,
  updatedBy: string,
): Promise<{ ok: true; maskedUrl: string } | { ok: false; error: string }> {
  const validation = validateRfqWebhookUrl(rawUrl);
  if (!validation.ok) return validation;
  const saved = await setDeveloperSetting(
    RFQ_INTAKE_SETTINGS.OUTBOUND_WEBHOOK_URL,
    validation.url || null,
    updatedBy,
  );
  if (!saved) {
    return { ok: false, error: "Could not save webhook URL" };
  }
  return { ok: true, maskedUrl: maskRfqWebhookUrl(validation.url) };
}

export async function sendRfqTestEvent(
  rawUrl?: string,
  fetcher: Fetcher = fetch,
): Promise<
  | { ok: true; status: number }
  | { ok: false; status?: number; error: string }
> {
  const candidate =
    rawUrl ??
    (await getDeveloperSetting(RFQ_INTAKE_SETTINGS.OUTBOUND_WEBHOOK_URL)) ??
    "";
  const validation = validateRfqWebhookUrl(candidate);
  if (!validation.ok) return validation;
  if (!validation.url) {
    return { ok: false, error: "Enter or save a webhook URL first" };
  }
  const event: RfqTestWebhookEvent = {
    eventId: randomUUID(),
    event: "rfq.test",
    occurredAt: new Date().toISOString(),
    data: { test: true },
  };
  try {
    const result = await deliverRfqWebhook(validation.url, event, fetcher);
    if (!result.ok) {
      return {
        ok: false,
        status: result.status,
        error: `Receiver returned HTTP ${result.status}`,
      };
    }
    return { ok: true, status: result.status };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Webhook request failed",
    };
  }
}

export const httpRfqNotifier: RfqNotifier = {
  notify(event) {
    void (async () => {
      const url = await getDeveloperSetting(
        RFQ_INTAKE_SETTINGS.OUTBOUND_WEBHOOK_URL,
      );
      if (!url) return;
      const result = await deliverRfqWebhook(url, event);
      if (!result.ok) {
        console.error(
          `[RFQ Intake] outbound webhook ${maskRfqWebhookUrl(url)} returned HTTP ${result.status}`,
        );
      }
    })().catch((error) => {
      console.error(
        "[RFQ Intake] outbound webhook delivery failed",
        error instanceof Error ? error.message : String(error),
      );
    });
  },
};
