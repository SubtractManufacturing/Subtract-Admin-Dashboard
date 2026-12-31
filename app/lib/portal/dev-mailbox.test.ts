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
  clearEnvCache();
}

const LOCAL = "http://portal.localhost:5173";
beforeEach(() => vi.unstubAllGlobals());

it("is off unless configured", () => {
  configure(undefined, "https://portal.test");
  expect(devMailbox()).toBeNull();
});

it.each([
  ["http://127.0.0.1:54324", "https://portal.test"],
  ["https://mail.example.test", LOCAL],
  ["http://127.0.0.1.example.test", LOCAL],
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
