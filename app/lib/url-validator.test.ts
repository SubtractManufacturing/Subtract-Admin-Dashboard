import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  getSafeRedirectUrl,
  isAllowedAuthRedirect,
  isValidRedirectUrl,
} from "./url-validator";

/** What staff see in the address bar. */
const APP = "https://admin.example";
/** What the server sees: TLS ends at the proxy, so remix-serve builds http URLs. */
const request = new Request("http://admin.example/login?next=x");

/** Where a browser on the app goes when it receives `Location: value`. */
const landsOn = (value: string) => new URL(value, `${APP}/login`).origin;

describe("getSafeRedirectUrl", () => {
  it.each([
    "/",
    "/orders",
    "/quotes/12?tab=parts&next=/orders#line-3",
    "/customers?q=50%25%20off",
    "/orders?return=https://admin.example/x",
  ])("sends staff back to the page they came from: %s", (path) => {
    expect(getSafeRedirectUrl(path, request)).toBe(path);
  });

  it.each([
    ["missing", null],
    ["empty", ""],
    ["another site", "https://evil.example/login"],
    ["protocol-relative", "//evil.example"],
    ["three slashes", "///evil.example"],
    ["two backslashes", "\\\\evil.example"],
    ["backslash then slash", "\\/evil.example"],
    ["leading space before slashes", "  //evil.example"],
    ["leading tab before slashes", "\t//evil.example"],
    ["user info that looks like the app", "https://admin.example@evil.example/"],
    ["app host as a subdomain", "https://admin.example.evil.example/"],
    ["the same host on another port", "http://admin.example:8080/"],
    ["script URL", "javascript:alert(1)"],
    ["script URL split by a newline", "java\nscript:alert(1)"],
    ["data URL", "data:text/html,<script>alert(1)</script>"],
    ["an encoded traversal", "/quotes/%2e%2E/%2e%2e/login"],
    ["a plain traversal", "/quotes/../../login"],
  ])("falls back to the dashboard for %s", (_name, value) => {
    expect(getSafeRedirectUrl(value, request)).toBe("/");
    expect(getSafeRedirectUrl(value, request, "/orders")).toBe("/orders");
  });

  // Browsers read "\" as "/", and drop tabs and newlines, before they resolve a URL.
  it.fails.each([
    ["a backslash", "/\\evil.example/login"],
    ["a backslash and a slash", "/\\/evil.example/login"],
    ["a tab", "/\t/evil.example/login"],
    ["a tab and a backslash", "/\t\\evil.example/login"],
  ])("BUG: /login?next= with %s after the slash sends staff to another site", (_name, value) => {
    expect(landsOn(getSafeRedirectUrl(value, request))).toBe(APP);
  });

  // `http:host` is a relative path under an http base (the server) but a full
  // address under an https base (the browser).
  it.fails.each(["http:evil.example", "http:/evil.example", "HTTP:evil.example/login"])(
    "BUG: behind a TLS proxy, next=%s passes the origin check and leaves the site",
    (value) => {
      expect(landsOn(getSafeRedirectUrl(value, request))).toBe(APP);
    },
  );

  it.fails("BUG: a line break in next makes the response after a successful login crash", () => {
    const location = getSafeRedirectUrl("/orders\r\nSet-Cookie: a=b", request);
    expect(() => new Headers({ Location: location })).not.toThrow();
  });

  it("never leaves the site for plain path-like input", async () => {
    const segment = fc.stringMatching(/^[A-Za-z0-9._~@:%-]{0,8}$/);
    await fc.assert(
      fc.property(fc.array(segment, { maxLength: 5 }), fc.constantFrom("", "/", "//", "https://"), (parts, start) => {
        const value = start + parts.join("/");
        if (/^https?:/i.test(value) && !value.startsWith("https://")) return; // covered above
        expect(landsOn(getSafeRedirectUrl(value, request))).toBe(APP);
      }),
      { numRuns: 500 },
    );
  });
});

describe("isValidRedirectUrl", () => {
  it.each(["http://admin.example/orders", "/orders", "orders?page=2"])(
    "accepts %s on the request's own origin",
    (value) => expect(isValidRedirectUrl(value, request)).toBe(true),
  );

  it.each([
    null,
    "",
    "http://",
    "https://admin.example/orders",
    "http://evil.example/orders",
    "/x?y=%0d%0aSet-Cookie:a",
    "/x?y=%00",
    "/x\u0000",
    "/x\u001f",
    "/x?onload=alert(1)",
    "/x?u=JavaScript:alert(1)",
  ])("rejects %j", (value) => {
    expect(isValidRedirectUrl(value, request)).toBe(false);
  });
});

describe("isAllowedAuthRedirect", () => {
  it.each(["/", "/orders", "/orders/12", "/settings?tab=email", "/crm/x"])("allows %s", (path) => {
    expect(isAllowedAuthRedirect(path)).toBe(true);
  });

  it.each(["/ordersx", "/admin", "/cutover", "orders", "https://evil.example/orders", ""])(
    "does not allow %j",
    (path) => expect(isAllowedAuthRedirect(path)).toBe(false),
  );

  it.fails("BUG: the entry for the home page also allows //another-site", () => {
    expect(isAllowedAuthRedirect("//evil.example")).toBe(false);
  });
});
