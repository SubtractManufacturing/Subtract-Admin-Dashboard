import { getEnv } from "~/lib/env.server";
import { portalOrigin } from "./origin.server";

/**
 * A Mailpit inbox for local review, from PORTAL_DEV_MAILBOX_URL. Portal links
 * stay on this machine: both the portal and the inbox must be loopback, so the
 * setting cannot divert mail from a deployed portal.
 */
export function devMailbox(): string | null {
  const value = getEnv("PORTAL_DEV_MAILBOX_URL")?.trim();
  if (!value) return null;
  const local = (url: string) =>
    /^(localhost|[\w-]+\.localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname);
  if (!local(value) || !local(portalOrigin()))
    throw new Error("PORTAL_DEV_MAILBOX_URL only works with a local inbox and a local portal.");
  return value;
}

export async function sendToDevMailbox(
  mailbox: string,
  message: { to: string; subject: string; html: string; text: string },
) {
  const response = await fetch(new URL("/api/v1/send", mailbox), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      From: { Email: "portal@example.test", Name: "Subtract portal (local)" },
      To: [{ Email: message.to }],
      Subject: message.subject,
      HTML: message.html,
      Text: message.text,
    }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`The local inbox returned ${response.status}`);
}
