import { createHash } from "node:crypto";
import { http, HttpResponse, delay } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PWNED_PASSWORD } from "~/test/mocks/handlers";
import { mockServices } from "~/test/mocks/server";

import { checkPasswordAgainstHibp } from "./password-security.server";

const services = mockServices();
const RANGE = "https://api.pwnedpasswords.com/range/:prefix";
const UNVERIFIED = {
  checked: false,
  isPwned: false,
  pwnedCount: 0,
  warning: "Unable to verify breached-password status right now.",
};

afterEach(() => vi.useRealTimers());

const suffixOf = (password: string) =>
  createHash("sha1").update(password).digest("hex").toUpperCase().slice(5);

describe("checkPasswordAgainstHibp", () => {
  it("reports a leaked password with how often it was seen", async () => {
    expect(await checkPasswordAgainstHibp(PWNED_PASSWORD)).toEqual({
      checked: true,
      isPwned: true,
      pwnedCount: 4211,
    });
  });

  it("clears a password that is not in the list", async () => {
    expect(await checkPasswordAgainstHibp("a-unique-shop-password")).toEqual({
      checked: true,
      isPwned: false,
      pwnedCount: 0,
    });
  });

  it("sends only the first five characters of the hash, never the password", async () => {
    await checkPasswordAgainstHibp(PWNED_PASSWORD);
    const [call] = services.calls("hibp");
    const hash = createHash("sha1").update(PWNED_PASSWORD).digest("hex").toUpperCase();
    expect(call.url).toBe(`https://api.pwnedpasswords.com/range/${hash.slice(0, 5)}`);
    expect(call.body).toBe("");
  });

  it("treats a padding row (count 0) for the same hash as not leaked", async () => {
    services.use(http.get(RANGE, () => HttpResponse.text(`${suffixOf("padded-password")}:0\r\n`)));
    expect(await checkPasswordAgainstHibp("padded-password")).toMatchObject({ checked: true, isPwned: false });
  });

  it.each([
    ["is down", () => HttpResponse.error()],
    ["answers 503", () => new HttpResponse("busy", { status: 503 })],
    ["rate limits us", () => new HttpResponse(null, { status: 429 })],
  ])("says it could not check when the service %s", async (_name, answer) => {
    services.use(http.get(RANGE, answer));
    expect(await checkPasswordAgainstHibp(PWNED_PASSWORD)).toEqual(UNVERIFIED);
  });

  it("gives up after four seconds instead of holding the form", async () => {
    services.use(http.get(RANGE, async () => {
      await delay("infinite");
      return HttpResponse.text("");
    }));
    vi.useFakeTimers();
    let settled = false;
    const result = checkPasswordAgainstHibp("slow-service-password").finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(3_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(UNVERIFIED);
  });

  it("does not call the service for an empty password", async () => {
    expect(await checkPasswordAgainstHibp("")).toMatchObject({ checked: false, isPwned: false });
    expect(services.calls("hibp")).toHaveLength(0);
  });
});
