import { beforeEach, expect, it, vi } from "vitest";
import { clearEnvCache } from "~/lib/env.server";
import { devMailbox, sendToDevMailbox } from "./dev-mailbox.server";

function configure(mailbox: string | undefined, portal: string, supabase = "http://127.0.0.1:54321") {
  vi.unstubAllEnvs();
  vi.stubEnv("PORTAL_DEV_MAILBOX_URL", mailbox);
  vi.stubEnv("PORTAL_ORIGIN", portal);
  vi.stubEnv("SUPABASE_URL", supabase);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("PUBLIC_APP_URL", "http://localhost:5173");
  vi.stubEnv("PORTAL_DEV_SUPABASE_PROJECT_REF", "");
  clearEnvCache();
}

const LOCAL = "http://portal.localhost:5173";
const INBOX = "http://127.0.0.1:54324";
const REF = "abcdefghijklmnopqrst";
const HOSTED = `https://${REF}.supabase.co`;

/** A working shared development project, then `changes`. */
function configureHosted(changes: Record<string, string | undefined> = {}) {
  configure(INBOX, LOCAL, HOSTED);
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("PORTAL_DEV_SUPABASE_PROJECT_REF", REF);
  for (const [name, value] of Object.entries(changes)) vi.stubEnv(name, value);
  clearEnvCache();
}

beforeEach(() => vi.unstubAllGlobals());

it("is off unless configured", () => {
  configure(undefined, "https://portal.test");
  expect(devMailbox()).toBeNull();
});

it.each([
  ["http://127.0.0.1:54324", "https://portal.test"],
  ["https://mail.example.test", LOCAL],
  ["http://127.0.0.1.example.test", LOCAL],
  ["ftp://127.0.0.1:54324", LOCAL],
  ["http://user:pass@127.0.0.1:54324", LOCAL],
  ["http://127.0.0.1@mail.example.test", LOCAL],
])("refuses inbox %s for portal %s", (mailbox, portal) => {
  configure(mailbox, portal);
  expect(() => devMailbox()).toThrow();
});

it.each(["https://project.supabase.co", "https://127.0.0.1.supabase.co", "not a URL", ""])(
  "refuses a local inbox while sign-ins live in %s",
  (supabase) => {
    configure("http://127.0.0.1:54324", LOCAL, supabase);
    expect(() => devMailbox()).toThrow("local SUPABASE_URL");
  },
);

it.each(["production", "test", undefined])(
  "accepts an all-local setup when NODE_ENV is %s",
  (mode) => {
    configure(INBOX, LOCAL);
    vi.stubEnv("NODE_ENV", mode);
    expect(devMailbox()).toBe(INBOX);
  },
);

it.each([
  {},
  { SUPABASE_URL: HOSTED + "/" },
  { SUPABASE_URL: "", NEXT_PUBLIC_SUPABASE_URL: HOSTED },
  { PORTAL_DEV_MAILBOX_URL: "https://localhost:54324" },
])("accepts the pinned development project with %o", (changes) => {
  configureHosted(changes);
  expect(devMailbox()).toBe(process.env.PORTAL_DEV_MAILBOX_URL);
});

it.each<Record<string, string | undefined>>([
  { NODE_ENV: "production" },
  { NODE_ENV: "test" },
  { NODE_ENV: undefined },
  // The pin
  { PORTAL_DEV_SUPABASE_PROJECT_REF: undefined },
  { PORTAL_DEV_SUPABASE_PROJECT_REF: "true" },
  { PORTAL_DEV_SUPABASE_PROJECT_REF: "*" },
  { PORTAL_DEV_SUPABASE_PROJECT_REF: HOSTED },
  { PORTAL_DEV_SUPABASE_PROJECT_REF: "tsrqponmlkjihgfedcba" },
  { PORTAL_DEV_SUPABASE_PROJECT_REF: "abc", SUPABASE_URL: "https://abc.supabase.co" },
  { PORTAL_DEV_SUPABASE_PROJECT_REF: "evil.test/#", SUPABASE_URL: "https://evil.test/#.supabase.co" },
  // The project address
  { SUPABASE_URL: "https://tsrqponmlkjihgfedcba.supabase.co" },
  // Staff sign in with SUPABASE_URL, so a matching fallback does not count.
  { SUPABASE_URL: "https://auth.example.test", NEXT_PUBLIC_SUPABASE_URL: HOSTED },
  { SUPABASE_URL: `http://${REF}.supabase.co` },
  { SUPABASE_URL: `${HOSTED}:8443` },
  { SUPABASE_URL: `${HOSTED}.example.test` },
  { SUPABASE_URL: `${HOSTED}/auth/v1` },
  { SUPABASE_URL: `${HOSTED}//` },
  { SUPABASE_URL: `${HOSTED}?x=1` },
  { SUPABASE_URL: `${HOSTED}#x` },
  { SUPABASE_URL: `${HOSTED}@example.test` },
  { SUPABASE_URL: `https://user:pass@${REF}.supabase.co` },
  // The local parts
  { PUBLIC_APP_URL: "https://staff.example.test" },
  { PUBLIC_APP_URL: "http://localhost.example.test" },
  { PORTAL_ORIGIN: "https://portal.example.test" },
  { PORTAL_DEV_MAILBOX_URL: "https://mail.example.test" },
  { PORTAL_DEV_MAILBOX_URL: "ftp://127.0.0.1:54324" },
])("refuses a hosted project with %o", (changes) => {
  configureHosted(changes);
  expect(() => devMailbox()).toThrow("PORTAL_DEV_SUPABASE_PROJECT_REF");
});

it.each([302, 307, 308])("never follows a %s from the inbox", async (status) => {
  configureHosted();
  const fetch = vi.fn(
    async () => new Response(null, { status, headers: { Location: "https://evil.test" } }),
  );
  vi.stubGlobal("fetch", fetch);
  const message = { to: "lee@mill.test", subject: "Reset", html: "<p>Link</p>", text: "Link" };
  await expect(sendToDevMailbox(devMailbox()!, message)).rejects.toThrow(String(status));
  expect(fetch).toHaveBeenCalledOnce();
  const [, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(init.redirect).toBe("manual");
});

it("delivers to the local inbox", async () => {
  configure("http://127.0.0.1:54324", LOCAL);
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const message = { to: "lee@mill.test", subject: "Reset", html: "<p>Link</p>", text: "Link" };
  await sendToDevMailbox(devMailbox()!, message);
  const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(url.href).toBe("http://127.0.0.1:54324/api/v1/send");
  expect(JSON.parse(String(init.body))).toMatchObject({
    To: [{ Email: "lee@mill.test" }],
    Subject: "Reset",
    Text: "Link",
  });
});
