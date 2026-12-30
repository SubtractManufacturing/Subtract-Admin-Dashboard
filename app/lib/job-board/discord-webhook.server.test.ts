import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import { mockServices } from "~/test/mocks/server";

import { createFetchDiscordWebhookClient } from "./discord-webhook.server";

const services = mockServices();
const HOOK = "https://discord.com/api/webhooks/123/token";
let client: ReturnType<typeof createFetchDiscordWebhookClient>;
// Made per test: the client keeps the `fetch` it was created with, which must be the mocked one.
beforeEach(() => {
  client = createFetchDiscordWebhookClient();
});

describe("posting to Discord", () => {
  it("sends text and asks Discord for the message id we need to edit it later", async () => {
    const message = await client.executeWebhook(HOOK, { content: "New job" });
    expect(message.id).toMatch(/^discord_/);
    const [call] = services.calls("discord", "executeWebhook");
    expect(call.url).toBe(`${HOOK}?wait=true`);
    expect(call.body).toEqual({ content: "New job" });
  });

  it("sends files with their names, in order, next to the text", async () => {
    await client.executeWebhook(HOOK, {
      content: "Files",
      files: [
        { name: "bracket.step", data: Buffer.from("cad") },
        { name: "drawing.pdf", data: Buffer.from("pdf!") },
      ],
    });
    expect(services.calls("discord")[0].body).toEqual({
      payload_json: '{"content":"Files"}',
      "files[0]": { file: "bracket.step", size: 3 },
      "files[1]": { file: "drawing.pdf", size: 4 },
    });
  });

  it("keeps the thread the webhook posts to", async () => {
    await client.executeWebhook(`${HOOK}?thread_id=77`, { content: "x" });
    expect(new URL(services.calls("discord")[0].url).search).toBe("?thread_id=77&wait=true");
  });

  it.each([
    [429, '{"message":"You are being rate limited."}', "You are being rate limited."],
    [404, '{"message":"Unknown Webhook"}', "Unknown Webhook"],
    [500, "", "Discord webhook returned HTTP 500"],
    [302, "", "Discord webhook returned HTTP 302"],
  ])("fails with status %i and Discord's reason", async (status, body, reason) => {
    services.use(http.post("https://discord.com/api/webhooks/:id/:token", () => new HttpResponse(body, { status })));
    await expect(client.executeWebhook(HOOK, { content: "x" })).rejects.toMatchObject({
      name: "DiscordWebhookError",
      status,
      message: expect.stringContaining(reason),
    });
  });

  it("fails when Discord cannot be reached", async () => {
    services.use(http.post("https://discord.com/api/webhooks/:id/:token", () => HttpResponse.error()));
    await expect(client.executeWebhook(HOOK, { content: "x" })).rejects.toThrow();
  });
});

describe("editing a message", () => {
  it("changes the given message", async () => {
    await client.editWebhookMessage(HOOK, "555", { content: "Claimed" });
    const [call] = services.calls("discord", "editWebhookMessage");
    expect(call.url).toBe(`${HOOK}/messages/555`);
    expect(call.body).toEqual({ content: "Claimed" });
  });

  it("reports a message that no longer exists", async () => {
    services.use(
      http.patch("https://discord.com/api/webhooks/:id/:token/messages/:m", () => new HttpResponse(null, { status: 404 })),
    );
    await expect(client.editWebhookMessage(HOOK, "555", { content: "x" })).rejects.toMatchObject({
      status: 404,
      message: "Discord edit returned HTTP 404",
    });
  });

  it("edits a message in the thread the webhook posts to", async () => {
    const urls: string[] = [];
    const recording = createFetchDiscordWebhookClient(async (url) => {
      urls.push(String(url));
      return new Response("{}");
    });
    await recording.editWebhookMessage(`${HOOK}?thread_id=77`, "555", { content: "Claimed" });
    expect(new URL(urls[0]).pathname).toBe("/api/webhooks/123/token/messages/555");
    expect(new URL(urls[0]).search).toBe("?thread_id=77");
  });
});
