/**
 * Default behaviour of every third-party HTTP service the app calls. Vitest
 * uses these through `~/test/mocks/server`; the Playwright run loads the same
 * handlers into the real server and worker processes, so both layers agree on
 * what "Stripe" or "Postmark" answers.
 *
 * S3 is deliberately absent: tests use a real S3Mock container, because the
 * bugs there are in how we drive the AWS SDK.
 */
import { createHash } from "node:crypto";
import { http, HttpResponse, type HttpHandler } from "msw";

import { readBody, type RecordedCall, type Recorder } from "./recorder";
import {
  SUPABASE_TEST_URL,
  TEST_USERS,
  supabaseSession,
  supabaseUser,
  userFromBearer,
} from "./users";

export const CONVERSION_TEST_URL = "http://conversion.test";
/** The one password the breach service reports as leaked. */
export const PWNED_PASSWORD = "password-in-every-breach-1";
/** Any Postmark recipient at this domain is rejected as inactive (HTTP 422). */
export const BOUNCING_DOMAIN = "bounce.example";

let sequence = 0;
const nextId = (prefix: string) => `${prefix}_test_${++sequence}`;

export function createHandlers(record: Recorder): HttpHandler[] {
  const log = async (
    service: RecordedCall["service"],
    operation: string,
    request: Request,
  ) => {
    const body = await readBody(request);
    record({ service, operation, method: request.method, url: request.url, body });
    return body;
  };

  const links = new Map<string, Record<string, unknown>>();

  return [
    // ---- Supabase Auth ----------------------------------------------------
    http.post(`${SUPABASE_TEST_URL}/auth/v1/token`, async ({ request }) => {
      const grant = new URL(request.url).searchParams.get("grant_type");
      const body = (await log("supabase", `token:${grant}`, request)) as {
        email?: string;
        password?: string;
        refresh_token?: string;
      };
      const user = Object.values(TEST_USERS).find((candidate) =>
        grant === "refresh_token"
          ? body.refresh_token === `refresh-${candidate.id}`
          : candidate.email === body.email && candidate.password === body.password,
      );
      return user
        ? HttpResponse.json(supabaseSession(user))
        : HttpResponse.json(
            { error_code: "invalid_credentials", msg: "Invalid login credentials" },
            { status: 400 },
          );
    }),
    http.get(`${SUPABASE_TEST_URL}/auth/v1/user`, ({ request }) => {
      const user = userFromBearer(request.headers.get("authorization"));
      return user
        ? HttpResponse.json(supabaseUser(user))
        : HttpResponse.json({ msg: "invalid token" }, { status: 401 });
    }),
    http.put(`${SUPABASE_TEST_URL}/auth/v1/user`, async ({ request }) => {
      await log("supabase", "updateUser", request);
      const user = userFromBearer(request.headers.get("authorization"));
      return user
        ? HttpResponse.json(supabaseUser(user))
        : HttpResponse.json({ msg: "invalid token" }, { status: 401 });
    }),
    http.post(`${SUPABASE_TEST_URL}/auth/v1/logout`, async ({ request }) => {
      await log("supabase", "logout", request);
      return new HttpResponse(null, { status: 204 });
    }),
    http.post(`${SUPABASE_TEST_URL}/auth/v1/recover`, async ({ request }) => {
      await log("supabase", "recover", request);
      return HttpResponse.json({});
    }),
    http.post(`${SUPABASE_TEST_URL}/auth/v1/verify`, async ({ request }) => {
      const body = (await log("supabase", "verify", request)) as { token_hash?: string };
      return body.token_hash === "valid-token"
        ? HttpResponse.json(supabaseSession(TEST_USERS.user))
        : HttpResponse.json(
            { error_code: "otp_expired", msg: "Email link is invalid or has expired" },
            { status: 403 },
          );
    }),
    http.post(`${SUPABASE_TEST_URL}/auth/v1/invite`, async ({ request }) => {
      const body = (await log("supabase", "invite", request)) as { email: string };
      const id = createHash("sha256").update(body.email).digest("hex");
      return HttpResponse.json(
        supabaseUser({
          id: `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`,
          email: body.email,
          name: "",
          role: "User",
          password: "",
        }),
      );
    }),
    http.delete(`${SUPABASE_TEST_URL}/auth/v1/admin/users/:id`, async ({ request }) => {
      await log("supabase", "deleteUser", request);
      return HttpResponse.json({});
    }),

    // ---- Postmark ---------------------------------------------------------
    http.post("https://api.postmarkapp.com/email", async ({ request }) => {
      const body = (await log("postmark", "send", request)) as { To?: string };
      if (body.To?.includes(`@${BOUNCING_DOMAIN}`)) {
        return HttpResponse.json(
          { ErrorCode: 406, Message: "Recipient is inactive" },
          { status: 422 },
        );
      }
      return HttpResponse.json({
        ErrorCode: 0,
        Message: "OK",
        MessageID: nextId("postmark"),
        To: body.To,
      });
    }),

    // ---- Have I Been Pwned -------------------------------------------------
    http.get("https://api.pwnedpasswords.com/range/:prefix", async ({ request, params }) => {
      await log("hibp", "range", request);
      const hash = createHash("sha1").update(PWNED_PASSWORD).digest("hex").toUpperCase();
      const padding = "0".repeat(35) + ":0";
      return HttpResponse.text(
        params.prefix === hash.slice(0, 5) ? `${padding}\r\n${hash.slice(5)}:4211` : padding,
      );
    }),

    // ---- Stripe -----------------------------------------------------------
    http.post("https://api.stripe.com/v1/payment_links", async ({ request }) => {
      const body = (await log("stripe", "paymentLinks.create", request)) as Record<string, string>;
      const id = nextId("plink");
      const link = {
        id,
        object: "payment_link",
        active: true,
        url: `https://buy.stripe.com/${id}`,
        metadata: {},
        amount: Number(body["line_items[0][price_data][unit_amount]"] ?? 0),
      };
      links.set(id, link);
      return HttpResponse.json(link);
    }),
    http.post("https://api.stripe.com/v1/payment_links/:id", async ({ request, params }) => {
      const body = (await log("stripe", "paymentLinks.update", request)) as Record<string, string>;
      const link = links.get(String(params.id)) ?? { id: params.id, object: "payment_link" };
      return HttpResponse.json({ ...link, active: body.active !== "false" });
    }),
    http.get("https://api.stripe.com/v1/payment_links/:id/line_items", async ({ request, params }) => {
      await log("stripe", "paymentLinks.listLineItems", request);
      const amount = links.get(String(params.id))?.amount ?? 0;
      return HttpResponse.json({
        object: "list",
        has_more: false,
        data: [{ id: "li_test", object: "item", amount_total: amount, quantity: 1 }],
      });
    }),
    http.get("https://api.stripe.com/v1/checkout/sessions", async ({ request }) => {
      await log("stripe", "checkout.sessions.list", request);
      return HttpResponse.json({ object: "list", has_more: false, data: [] });
    }),

    // ---- Discord job board --------------------------------------------------
    http.post("https://discord.com/api/webhooks/:id/:token", async ({ request }) => {
      await log("discord", "executeWebhook", request);
      return HttpResponse.json({ id: nextId("discord"), channel_id: "1", attachments: [] });
    }),
    http.patch(
      "https://discord.com/api/webhooks/:id/:token/messages/:messageId",
      async ({ request, params }) => {
        await log("discord", "editWebhookMessage", request);
        return HttpResponse.json({ id: params.messageId });
      },
    ),

    // ---- CAD conversion service ------------------------------------------------
    http.get(`${CONVERSION_TEST_URL}/health`, () => HttpResponse.json({ status: "ok" })),
    http.get(`${CONVERSION_TEST_URL}/formats`, () =>
      HttpResponse.json({
        input_formats: ["step", "stp", "iges"],
        output_formats: ["glb", "stl"],
        format_details: {},
      }),
    ),
    http.post(`${CONVERSION_TEST_URL}/convert`, async ({ request }) => {
      await log("conversion", "convert", request);
      return HttpResponse.json({ job_id: nextId("job"), status: "pending" });
    }),
    http.get(`${CONVERSION_TEST_URL}/status/:id`, ({ params }) =>
      HttpResponse.json({ job_id: params.id, status: "completed", output_file: "part.glb" }),
    ),
    http.get(`${CONVERSION_TEST_URL}/download/:id`, () =>
      HttpResponse.arrayBuffer(new TextEncoder().encode("glTF-test-mesh").buffer, {
        headers: { "content-disposition": 'attachment; filename="part.glb"' },
      }),
    ),
  ];
}
