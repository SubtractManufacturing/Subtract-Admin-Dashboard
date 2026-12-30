import { afterEach, describe, expect, it, vi } from "vitest";

import { clearEnvCache } from "../env.server";
import { isEmailDomainAllowed } from "./email-domains.server";
import { stableOutboundIdempotencyKey } from "./idempotency-key.server";
import { parseRequiredAttachmentDocumentKindsFromForm } from "./required-attachment-kinds.server";

afterEach(() => {
  vi.unstubAllEnvs();
  clearEnvCache();
});

describe("which sender addresses are allowed", () => {
  it.each([
    ["subtract.example", "quotes@subtract.example", true],
    ["subtract.example", "Quotes@SUBTRACT.example", true],
    ["Subtract.example, parts.example", "a@parts.example", true],
    ["subtract.example", "a@mail.subtract.example", false],
    ["subtract.example", "a@subtract.example.evil.example", false],
    ["subtract.example", "a@evil.example@subtract.example", false],
    ["subtract.example", "subtract.example", false],
    [" , ", "a@subtract.example", false],
    ["", "a@subtract.example", false],
  ])("EMAIL_DOMAIN=%j allows %s: %s", (domains, email, allowed) => {
    clearEnvCache();
    vi.stubEnv("EMAIL_DOMAIN", domains);
    expect(isEmailDomainAllowed(email)).toBe(allowed);
  });
});

describe("the key that keeps an automatic email from going out twice", () => {
  it("is the same for the same record across releases, and in the shape the queue accepts", () => {
    // Keys are stored in sent_emails for ever: a changed algorithm would send old acknowledgments again.
    const key = stableOutboundIdempotencyKey("quote_auto_created", "quote", "42");
    expect(key).toBe("488e6628-879f-93e7-1168-698c8a74b91a");
    expect(key).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  });

  it("differs per record, kind of record and kind of email", () => {
    const keys = [
      stableOutboundIdempotencyKey("quote_auto_created", "quote", "42"),
      stableOutboundIdempotencyKey("quote_auto_created", "quote", "43"),
      stableOutboundIdempotencyKey("quote_auto_created", "order", "42"),
      stableOutboundIdempotencyKey("quote_manual_created", "quote", "42"),
    ];
    expect(new Set(keys).size).toBe(4);
  });
});

it("reads the ticked document kinds once each and drops anything unknown", () => {
  const form = new FormData();
  for (const kind of ["quote", "passport", "purchase_order", "quote", ""]) form.append("requiredAttachmentDocumentKind", kind);
  expect(parseRequiredAttachmentDocumentKindsFromForm(form)).toEqual(["quote", "purchase_order"]);
  expect(parseRequiredAttachmentDocumentKindsFromForm(new FormData())).toEqual([]);
});
