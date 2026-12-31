import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { sendPostmarkTransactionalEmail } from "~/lib/email/postmark.server";
import { assertPortalEmailReady, sendPortalEmail } from "./email.server";

// The real layout and sanitizer. No database, inbox or email provider is reachable.
const { env, identity } = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
  identity: { fromEmail: "portal@example.org", fromDisplayName: "Subtract", replyToEmail: null },
}));
vi.mock("~/lib/env.server", () => ({ getEnv: (name: string) => env[name] }));
vi.mock("~/lib/db", () => {
  const query = { from: () => query, where: () => query, limit: async () => [identity] };
  return { db: { select: () => query } };
});
vi.mock("~/lib/email/postmark.server", () => ({
  sendPostmarkTransactionalEmail: vi.fn(async () => "message"),
  hasPostmarkToken: () => true,
}));
vi.mock("~/lib/featureFlags", () => ({ isOutboundEmailEnabled: async () => true }));
vi.mock("~/lib/email/templates.server", () => ({
  getEmailSettings: async () => ({ recipientOverride: null }),
}));

const send = vi.mocked(sendPostmarkTransactionalEmail);
const fetch = vi.fn(async () => new Response("{}"));
const link = "https://portal.example.org/portal/invite#token=abc";
const message = {
  to: "lee@example.org",
  subject: "Join the portal",
  body: `You have been invited.\n\n[Accept invitation](${link})`,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubGlobal("fetch", fetch);
  env.PUBLIC_APP_URL = "https://staff.example.org";
  env.PORTAL_ORIGIN = "https://portal.example.org";
  env.PORTAL_DEV_MAILBOX_URL = undefined;
  env.SUPABASE_URL = "http://127.0.0.1:54321";
  env.PORTAL_DEV_SUPABASE_PROJECT_REF = undefined;
});

function useSharedDevProject() {
  vi.stubEnv("NODE_ENV", "development");
  env.PUBLIC_APP_URL = "http://localhost:5173";
  env.PORTAL_ORIGIN = "http://portal.localhost:5173";
  env.PORTAL_DEV_MAILBOX_URL = "http://127.0.0.1:54324";
  env.PORTAL_DEV_SUPABASE_PROJECT_REF = "abcdefghijklmnopqrst";
  env.SUPABASE_URL = "https://abcdefghijklmnopqrst.supabase.co";
}

function expectLogo(html: string, origin: string) {
  const images = html.match(/<img[^>]*>/g);
  expect(images).toHaveLength(1);
  const logo = images![0];
  const src = new URL(/ src="([^"]+)"/.exec(logo)![1]);
  expect(src.href).toBe(`${origin}/subtract-manufacturing-logo-horizontal.png`);
  expect(existsSync(join(process.cwd(), "public", src.pathname))).toBe(true);
  expect(logo).toContain(' alt="Subtract Manufacturing"');
  // Outlook reads the attribute. Other clients read the style.
  expect(logo).toContain(' width="200"');
  expect(logo).toMatch(/style="[^"]*;width:200px;max-width:100%;height:auto/);
}

it("sends the current logo at its display size after sanitizing", async () => {
  await sendPortalEmail(message);
  expect(send).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
  const { htmlBody } = send.mock.calls[0][0];
  expectLogo(htmlBody, "https://staff.example.org");
  expect(htmlBody).toContain(`href="${link}"`);
});

it("shows the same logo in the local inbox", async () => {
  env.PUBLIC_APP_URL = "http://localhost:5173";
  env.PORTAL_ORIGIN = "http://portal.localhost:5173";
  env.PORTAL_DEV_MAILBOX_URL = "http://127.0.0.1:54324";
  await sendPortalEmail(message);
  expect(send).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
  const [, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expectLogo(JSON.parse(String(init.body)).HTML, "http://portal.localhost:5173");
});

it("loads the local inbox's logo from the local portal when the staff app is remote", async () => {
  env.PORTAL_ORIGIN = "http://portal.localhost:5173";
  env.PORTAL_DEV_MAILBOX_URL = "http://127.0.0.1:54324";
  await assertPortalEmailReady(message.to);
  await sendPortalEmail(message);
  expect(send).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
  const [, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expectLogo(JSON.parse(String(init.body)).HTML, "http://portal.localhost:5173");
});

it("refuses a local inbox for a hosted Supabase project", async () => {
  env.PORTAL_ORIGIN = "http://portal.localhost:5173";
  env.PORTAL_DEV_MAILBOX_URL = "http://127.0.0.1:54324";
  env.SUPABASE_URL = "https://project.supabase.co";
  await expect(assertPortalEmailReady(message.to)).rejects.toThrow("local SUPABASE_URL");
  await expect(sendPortalEmail(message)).rejects.toThrow("local SUPABASE_URL");
  expect(send).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("uses only the local inbox for the pinned development project", async () => {
  useSharedDevProject();
  await assertPortalEmailReady(message.to);
  await sendPortalEmail(message);
  expect(send).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
  const [url] = fetch.mock.calls[0] as unknown as [URL];
  expect(url.href).toBe("http://127.0.0.1:54324/api/v1/send");
});

it("refuses the pinned project outside development without sending anything", async () => {
  useSharedDevProject();
  vi.stubEnv("NODE_ENV", "production");
  await expect(assertPortalEmailReady(message.to)).rejects.toThrow("local SUPABASE_URL");
  await expect(sendPortalEmail(message)).rejects.toThrow("local SUPABASE_URL");
  expect(send).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ["is down", async () => Promise.reject(new Error("refused")), "refused"],
  ["fails", async () => new Response(null, { status: 500 }), "500"],
  ["redirects", async () => new Response(null, { status: 307 }), "307"],
])("never falls back to real email when the local inbox %s", async (_name, reply, error) => {
  useSharedDevProject();
  fetch.mockImplementationOnce(reply);
  await expect(sendPortalEmail(message)).rejects.toThrow(error);
  expect(fetch).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it("refuses a local inbox for a remote portal", async () => {
  env.PORTAL_DEV_MAILBOX_URL = "http://127.0.0.1:54324";
  await expect(assertPortalEmailReady(message.to)).rejects.toThrow("PORTAL_DEV_MAILBOX_URL");
  await expect(sendPortalEmail(message)).rejects.toThrow("PORTAL_DEV_MAILBOX_URL");
  expect(send).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
