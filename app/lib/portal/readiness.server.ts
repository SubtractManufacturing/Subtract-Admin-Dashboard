import { client } from "~/lib/db/client";
import { portalOrigin, refuseForeignPost, refuseStaffHost } from "./origin.server";
import { verifyPortalPermissions } from "./permissions.server";
import { portalSetupProblem } from "./supabase.server";

const COMMAND = "npm run db:verify-permissions";
// Generous, because a slow start would otherwise close the portal until a restart.
const TIME_LIMIT = 30_000;

/** Driver messages can name hosts, logins and queries, so keep only the code. */
function reason(error: unknown) {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  const found = [code, cause?.code].find(
    (value) => typeof value === "string" && /^\w{1,40}$/.test(value),
  );
  return found ?? (error instanceof Error ? "unexpected error" : "unknown");
}

async function check(): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const issues = await Promise.race([
      verifyPortalPermissions(client),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error(), { code: "TIMEOUT" })),
          TIME_LIMIT,
        );
      }),
    ]);
    if (issues.length === 0) return null;
    console.error(
      `[Portal] Closed: database permissions are wrong. Run ${COMMAND}, fix each issue, then restart the app.\n` +
        issues.map((issue) => `- ${issue}`).join("\n"),
    );
    return `The portal is closed because its database permissions are wrong. ${issues[0]} Run ${COMMAND} to list every issue, and fix them.`;
  } catch (error) {
    console.error(
      `[Portal] Closed: database permissions could not be checked (${reason(error)}). Run ${COMMAND}, then restart the app.`,
    );
    return `The portal is closed because its database permissions could not be checked. Run ${COMMAND} to see why.`;
  } finally {
    clearTimeout(timer);
  }
}

let result: Promise<string | null> | undefined;

/**
 * Why the database keeps the portal closed, or null. Safe to show to staff. It
 * is checked once per process and never rejects, so a fix needs a restart.
 */
export function portalPermissionProblem(): Promise<string | null> {
  return (result ??= check());
}

/** Starts the check at boot, so the first visitor rarely waits for it. */
export function startPortalCheck(): void {
  try {
    portalOrigin();
  } catch {
    return; // The portal is off.
  }
  void portalPermissionProblem();
}

/** What keeps invited people from using the portal, or null, for staff pages. */
export async function portalProblem(): Promise<string | null> {
  return portalSetupProblem() ?? (await portalPermissionProblem());
}

/**
 * Await this before any other work in a portal loader or action, directly or
 * through `portalSession`. It refuses other hosts, then holds the request until
 * the database permissions are known to be right.
 */
export async function requirePortalHost(request: Request): Promise<void> {
  refuseStaffHost(request);
  if (await portalPermissionProblem())
    throw new Response("The portal is temporarily unavailable.", {
      status: 503,
      headers: { "Cache-Control": "private, no-store" },
    });
}

/** Portal forms must also come from a page on the portal itself. */
export async function requirePortalPost(request: Request): Promise<void> {
  await requirePortalHost(request);
  refuseForeignPost(request);
}
