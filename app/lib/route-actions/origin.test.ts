import { afterEach, expect, it, vi } from "vitest";
import { isSameOriginPost } from "./origin.server";

afterEach(() => {
  vi.unstubAllEnvs();
});

function post(url: string, origin?: string, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: "POST",
    headers: origin === undefined ? headers : { ...headers, Origin: origin },
  });
}

it.each([
  "http://localhost:5173",
  "http://127.0.0.1:3000",
  "http://[::1]:5173",
  "https://portal.test",
])("allows same-origin forms on %s", (origin) => {
  expect(isSameOriginPost(post(origin + "/jobs", origin))).toBe(true);
});

it("preserves the public port when TLS ends before Remix without proxy headers", () => {
  const url = "http://portal.test:8443/jobs";
  expect(isSameOriginPost(post(url, "https://portal.test:8443"))).toBe(true);
  expect(isSameOriginPost(post(url, "https://portal.test"))).toBe(false);
});

it.each(["192.168.1.25", "10.1.2.3", "172.16.0.2", "172.31.255.1", "[fd00::25]"])(
  "permits direct LAN uploads on %s only in explicit development mode",
  (host) => {
    const origin = `http://${host}:5173`;
    vi.stubEnv("NODE_ENV", "development");
    expect(isSameOriginPost(post(origin, origin))).toBe(true);
    expect(isSameOriginPost(post(origin, `http://${host}:3000`))).toBe(false);
    expect(isSameOriginPost(post(`https://${host}:5173`, origin))).toBe(false);
    expect(isSameOriginPost(post(origin, origin, { "X-Forwarded-Proto": "https" }))).toBe(false);
    vi.stubEnv("NODE_ENV", "production");
    expect(isSameOriginPost(post(origin, origin))).toBe(false);
  },
);

it.each(["172.15.1.2", "172.32.1.2", "192.168.1.2.example.org", "portal.test"])(
  "keeps HTTPS mandatory for %s even in development",
  (host) => {
    vi.stubEnv("NODE_ENV", "development");
    const origin = `http://${host}:5173`;
    expect(isSameOriginPost(post(origin, origin))).toBe(false);
  },
);

it.each(["X-Forwarded-Proto", "X-Forwarded-Host", "X-Forwarded-For", "Forwarded"])(
  "requires HTTPS for requests forwarded with %s even in development",
  (name) => {
    vi.stubEnv("NODE_ENV", "development");
    const origin = "http://192.168.1.25:5173";
    const headers = { [name]: "http" };
    expect(isSameOriginPost(post(origin, origin, headers))).toBe(false);
    expect(isSameOriginPost(post(origin, "https://192.168.1.25:5173", headers))).toBe(true);
  },
);

it("does not let forwarded headers change the accepted host or port", () => {
  const headers = {
    Host: "portal.test",
    "X-Forwarded-Host": "other.test:8443",
    "X-Forwarded-Proto": "https",
  };
  expect(isSameOriginPost(post("http://portal.test", "https://other.test:8443", headers))).toBe(
    false,
  );
  // The Remix Express adapter can copy just the forwarded port into request.url.
  expect(
    isSameOriginPost(post("http://portal.test:8443", "https://portal.test:8443", headers)),
  ).toBe(false);
});

it.each([
  undefined,
  "null",
  "not a URL",
  "http://portal.test",
  "ftp://portal.test",
  "https://portal.test:8443",
  "https://portal.test.attacker.test",
  "https://user@portal.test",
  "https://portal.test/",
  "https://portal.test?query",
  "https://portal.test#fragment",
  "https://portal.test, https://other.test",
])("rejects invalid or foreign Origin %s", (origin) => {
  expect(isSameOriginPost(post("http://portal.test", origin))).toBe(false);
});

it("never downgrades HTTPS to HTTP, including on loopback", () => {
  const local = "http://localhost:3000";
  expect(isSameOriginPost(post("https://portal.test", "http://portal.test"))).toBe(false);
  expect(isSameOriginPost(post(local, local, { "X-Forwarded-Proto": "https" }))).toBe(false);
});

it("requires a POST over HTTP(S)", () => {
  const headers = { Origin: "https://portal.test" };
  expect(isSameOriginPost(new Request("https://portal.test", { method: "PUT", headers }))).toBe(
    false,
  );
  expect(isSameOriginPost(post("ftp://portal.test", "ftp://portal.test"))).toBe(false);
});
