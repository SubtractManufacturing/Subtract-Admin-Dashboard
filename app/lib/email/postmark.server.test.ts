import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockServices } from "~/test/mocks/server";
import type { PostmarkSendError, PostmarkTransactionalPayload } from "./postmark.server";

const services = mockServices();
const POSTMARK_URL = "https://api.postmarkapp.com/email";

/** The module reads its token and stream when it is first imported. */
async function loadPostmark(env: Record<string, string> = { POSTMARK_SERVER_TOKEN: "server-token" }) {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("POSTMARK_SERVER_TOKEN", undefined);
  vi.stubEnv("POSTMARK_API_TOKEN", undefined);
  vi.stubEnv("POSTMARK_MESSAGE_STREAM", undefined);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return import("./postmark.server");
}

const message: PostmarkTransactionalPayload = {
  fromEmail: "quotes@subtract.example",
  fromDisplayName: "Subtract Quotes",
  toAddresses: ["buyer@acme.example"],
  replyTo: "sales@subtract.example",
  subject: "Your quote",
  htmlBody: "<p>Hi</p>",
  textBody: "Hi",
};

const envelope = () => services.calls("postmark")[0]?.body as Record<string, unknown>;

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("who receives the message", () => {
  it("sends to the customer from the configured identity and returns Postmark's message id", async () => {
    const { sendPostmarkTransactionalEmail } = await loadPostmark();
    services.use(http.post(POSTMARK_URL, () => HttpResponse.json({ MessageID: "pm-123" }), { once: true }));
    await expect(sendPostmarkTransactionalEmail(message)).resolves.toBe("pm-123");

    await sendPostmarkTransactionalEmail(message);
    expect(envelope()).toEqual({
      From: "Subtract Quotes <quotes@subtract.example>",
      To: "buyer@acme.example",
      ReplyTo: "sales@subtract.example",
      Subject: "Your quote",
      HtmlBody: "<p>Hi</p>",
      TextBody: "Hi",
      Attachments: [],
    });
  });

  it("joins several recipients and leaves out headers that are not set", async () => {
    const { sendPostmarkTransactionalEmail } = await loadPostmark();
    await sendPostmarkTransactionalEmail({
      ...message,
      fromDisplayName: null,
      replyTo: null,
      toAddresses: ["a@acme.example", "b@acme.example"],
      ccAddresses: ["c@acme.example", "d@acme.example"],
    });
    expect(envelope()).toMatchObject({
      From: "quotes@subtract.example",
      To: "a@acme.example, b@acme.example",
      Cc: "c@acme.example, d@acme.example",
    });
    expect(envelope()).not.toHaveProperty("ReplyTo");
    expect(envelope()).not.toHaveProperty("Bcc");
    expect(envelope()).not.toHaveProperty("MessageStream");
  });

  it("with an override, reaches only the override address: neither the customer nor the cc", async () => {
    const { sendPostmarkTransactionalEmail } = await loadPostmark();
    await sendPostmarkTransactionalEmail({
      ...message,
      ccAddresses: ["boss@acme.example"],
      recipientOverride: "qa@subtract.example",
    });
    expect(envelope().To).toBe("qa@subtract.example");
    expect(JSON.stringify(envelope())).not.toContain("acme.example");
  });

  it.each([
    ["is a new address", " archive@subtract.example ", { ccAddresses: ["boss@acme.example"] }, "archive@subtract.example"],
    ["is blank", "   ", {}, undefined],
    ["repeats the recipient in another case", "Buyer@Acme.example", {}, undefined],
    ["repeats one of several ccs", "BOSS@acme.example", { ccAddresses: ["pa@acme.example", "boss@acme.example"] }, undefined],
    ["repeats the override", "QA@subtract.example", { recipientOverride: "qa@subtract.example" }, undefined],
    ["repeats one of several recipients", "b@acme.example", { toAddresses: ["a@acme.example", "b@acme.example"] }, undefined],
  ])("global bcc that %s", async (_case, globalBcc, extra, expected) => {
    const { sendPostmarkTransactionalEmail } = await loadPostmark();
    await sendPostmarkTransactionalEmail({ ...message, ...extra, globalBcc });
    expect(envelope().Bcc).toBe(expected);
  });
});

describe("configuration", () => {
  it("refuses to send, rather than pretending to, when no token is configured", async () => {
    const { sendPostmarkTransactionalEmail } = await loadPostmark({});
    await expect(sendPostmarkTransactionalEmail(message)).rejects.toThrow(/must be set to send emails/);
    expect(services.calls("postmark")).toHaveLength(0);
  });

  it.each([
    [{ POSTMARK_SERVER_TOKEN: "server", POSTMARK_API_TOKEN: "api" }, "server"],
    [{ POSTMARK_API_TOKEN: "api" }, "api"],
  ])("authenticates with %o", async (env, token) => {
    const { sendPostmarkTransactionalEmail } = await loadPostmark(env);
    let sentToken: string | null = null;
    services.use(
      http.post(POSTMARK_URL, ({ request }) => {
        sentToken = request.headers.get("x-postmark-server-token");
        return HttpResponse.json({ MessageID: "ok" });
      }),
    );
    await sendPostmarkTransactionalEmail(message);
    expect(sentToken).toBe(token);
  });

  it("uses the configured message stream", async () => {
    const { sendPostmarkTransactionalEmail } = await loadPostmark({
      POSTMARK_SERVER_TOKEN: "server",
      POSTMARK_MESSAGE_STREAM: "outbound-quotes",
    });
    await sendPostmarkTransactionalEmail(message);
    expect(envelope().MessageStream).toBe("outbound-quotes");
  });
});

describe("which failures are worth retrying", () => {
  const failure = async () => {
    const { sendPostmarkTransactionalEmail } = await loadPostmark();
    return sendPostmarkTransactionalEmail(message).then(
      () => {
        throw new Error("expected the send to fail");
      },
      (error: PostmarkSendError) => error,
    );
  };

  it.each([
    [400, true],
    [401, true],
    [422, true],
    [499, true],
    [429, false],
    [500, false],
    [503, false],
  ])("HTTP %i is permanent: %s", async (status, permanent) => {
    services.use(http.post(POSTMARK_URL, () => HttpResponse.json({ Message: "nope" }, { status })));
    const error = await failure();
    expect(error.permanent === true).toBe(permanent);
    expect(error.deliveryUnknown).toBeUndefined();
    expect(error.message).toContain(String(status));
  });

  it("keeps Postmark's explanation of a rejected recipient", async () => {
    services.use(
      http.post(POSTMARK_URL, () => HttpResponse.json({ ErrorCode: 406, Message: "Recipient is inactive" }, { status: 422 })),
    );
    expect((await failure()).message).toContain("Recipient is inactive");
  });

  it("reports a dropped connection as unknown: Postmark may have the message", async () => {
    services.use(http.post(POSTMARK_URL, () => HttpResponse.error()));
    const error = await failure();
    expect(error.permanent).toBeUndefined();
    expect(error.deliveryUnknown).toBe(true);
    expect(error.message).not.toMatch(/timed out/);
  });

  it.each(["ECONNREFUSED", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"])("lets %s be retried: nothing was sent", async (code) => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) }),
    );
    const error = await failure();
    expect(error).toMatchObject({ message: "fetch failed" });
    expect(error.deliveryUnknown ?? error.permanent).toBeUndefined();
  });

  const networkError = (code: string, syscall: string) => Object.assign(new Error(`${syscall} ${code}`), { code, syscall });
  const perAddress = (...errors: Array<ReturnType<typeof networkError>>) =>
    Object.assign(new AggregateError(errors), { code: errors[0].code });

  it.each([
    ["its only address", networkError("ETIMEDOUT", "connect")],
    ["every address", perAddress(networkError("ETIMEDOUT", "connect"), networkError("ENETUNREACH", "connect"))],
  ])("lets a timeout while connecting to %s be retried: nothing was sent", async (_case, cause) => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause }));
    const error = await failure();
    expect(error).toMatchObject({ message: "fetch failed" });
    expect(error.deliveryUnknown ?? error.permanent).toBeUndefined();
  });

  it.each([
    ["ETIMEDOUT", networkError("ETIMEDOUT", "read")],
    ["EHOSTUNREACH", networkError("EHOSTUNREACH", "write")],
    ["a mix of failures", perAddress(networkError("ECONNREFUSED", "connect"), networkError("ETIMEDOUT", "read"))],
  ])("reports %s on an open connection as unknown", async (_case, cause) => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause }));
    expect((await failure()).deliveryUnknown).toBe(true);
  });

  it("explains a request that hangs instead of waiting for ever", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      controller.abort(new DOMException("The operation timed out", "TimeoutError"));
      return controller.signal;
    });
    const error = await failure();
    expect(timeout).toHaveBeenCalledWith(60_000);
    expect(error.message).toMatch(/timed out after 60s/);
    expect(error.permanent).toBeUndefined();
    expect(error.deliveryUnknown).toBe(true);
    timeout.mockRestore();
  });
});
