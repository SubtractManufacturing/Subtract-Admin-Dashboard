import { getEnv } from "~/lib/env.server";
import { portalOrigin } from "./origin.server";

/** An HTTP(S) address on this computer, without a username or password. */
function isLocal(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    /^https?:$/.test(url.protocol) &&
    !url.username &&
    !url.password &&
    /^(localhost|[\w-]+\.localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)
  );
}

/**
 * True for the one hosted project that PORTAL_DEV_SUPABASE_PROJECT_REF names, in
 * development, with the staff site on this computer too. Compares the text as
 * written, so no other spelling of the address passes.
 */
function isPinnedDevProject(supabase: string) {
  if (process.env.NODE_ENV !== "development") return false;
  const ref = getEnv("PORTAL_DEV_SUPABASE_PROJECT_REF")?.trim() ?? "";
  return (
    /^[a-z]{20}$/.test(ref) &&
    supabase.replace(/\/$/, "") === `https://${ref}.supabase.co` &&
    isLocal(getEnv("PUBLIC_APP_URL")?.trim() ?? "")
  );
}

/**
 * A Mailpit inbox for local review, from PORTAL_DEV_MAILBOX_URL. Anyone who can
 * open the inbox can use its links, so the portal and the inbox must be loopback.
 * Supabase must be too, because links for a hosted project could belong to real
 * people. The only exception is a pinned development project.
 */
export function devMailbox(): string | null {
  const value = getEnv("PORTAL_DEV_MAILBOX_URL")?.trim();
  if (!value) return null;
  const supabase =
    getEnv("SUPABASE_URL")?.trim() || getEnv("NEXT_PUBLIC_SUPABASE_URL")?.trim() || "";
  if (
    ![value, portalOrigin()].every(isLocal) ||
    !(isLocal(supabase) || isPinnedDevProject(supabase))
  )
    throw new Error(
      "PORTAL_DEV_MAILBOX_URL only works with a local inbox, a local portal and a local SUPABASE_URL. In development, SUPABASE_URL may instead be the hosted project named by PORTAL_DEV_SUPABASE_PROJECT_REF, if PUBLIC_APP_URL is local.",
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
    // The message holds a sign-in link. A redirect could take it off this computer.
    redirect: "manual",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`The local inbox returned ${response.status}`);
}
