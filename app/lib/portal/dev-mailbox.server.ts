import { getEnv } from "~/lib/env.server";
import { portalOrigin } from "./origin.server";

/**
 * A Mailpit inbox for local review, from PORTAL_DEV_MAILBOX_URL. The portal, the
 * inbox and Supabase must all be loopback. Anyone who can open the inbox can use
 * its links, and in a hosted project those would belong to real people.
 */
export function devMailbox(): string | null {
  const value = getEnv("PORTAL_DEV_MAILBOX_URL")?.trim();
  if (!value) return null;
  const local = (url: string) =>
    URL.canParse(url) &&
    /^(localhost|[\w-]+\.localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname);
  const supabase =
    getEnv("SUPABASE_URL")?.trim() || getEnv("NEXT_PUBLIC_SUPABASE_URL")?.trim() || "";
  if (![value, portalOrigin(), supabase].every(local))
    throw new Error(
      "PORTAL_DEV_MAILBOX_URL only works with a local inbox, a local portal and a local SUPABASE_URL.",
    );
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
