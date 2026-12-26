import { describe, expect, it, vi } from "vitest";
import { runQuoteIntent } from "./action";
import { quoteIntents } from "./intents";
import { quoteSectionLocks } from "./view";
import { fakeQuoteDeps, formOf, locationOf, makeQuote, testAuth } from "./test-support";

/** Every intent the original route accepted. Dropping one silently breaks a button. */
const EXPECTED_INTENTS = [
  "addDrawingToExistingPart",
  "addLineItem",
  "archiveLineItem",
  "archiveQuote",
  "convertToOrder",
  "createNote",
  "deleteAttachment",
  "deleteDrawing",
  "deleteNote",
  "duplicateQuote",
  "emailPreview",
  "emailQueue",
  "generateInvoice",
  "generateQuote",
  "getNotes",
  "promoteLineItemToQuotePart",
  "receivePo",
  "regenerateMesh",
  "restoreLineItem",
  "restoreQuote",
  "reviseQuote",
  "savePriceCalculation",
  "sendQuoteReceivedEmail",
  "updateCustomer",
  "updateEstimatedDelivery",
  "updateLineItem",
  "updateNdaRequired",
  "updateNote",
  "updateQuote",
  "updateQuotePartAttributes",
  "updateStatus",
  "updateValidUntil",
  "updateVendor",
  "uploadAttachment",
];

describe("quote intent table", () => {
  it("exposes exactly the intents the UI submits", () => {
    expect(Object.keys(quoteIntents).sort()).toEqual(EXPECTED_INTENTS);
  });
});

describe("runQuoteIntent", () => {
  const base = () => ({
    quote: makeQuote(),
    auth: testAuth,
    deps: fakeQuoteDeps(),
  });

  it("builds the actor from the signed-in user", async () => {
    const input = base();
    await runQuoteIntent({
      ...input,
      formData: formOf({ intent: "updateNdaRequired", ndaRequired: "true" }),
      intent: "updateNdaRequired",
    });
    expect(input.deps.quotes.update).toHaveBeenCalledWith(
      7,
      { ndaRequired: true },
      { userId: "u1", userEmail: "ops@example.com" },
    );
  });

  it("answers unknown or missing intents with 400", async () => {
    for (const intent of ["nope", null]) {
      const res = await runQuoteIntent({ ...base(), formData: formOf({}), intent });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid action" });
    }
  });

  it("lets part-asset admin claim its intent before the table", async () => {
    const input = base();
    const claimed = new Response("claimed", { status: 202 });
    const res = await runQuoteIntent({
      ...input,
      formData: formOf({ intent: "archiveQuote" }),
      intent: "archiveQuote",
      partAssetAdmin: async () => claimed,
    });
    expect(res).toBe(claimed);
    expect(input.deps.quotes.archive).not.toHaveBeenCalled();
  });

  it("falls through to the table when part-asset admin declines", async () => {
    const input = base();
    const res = await runQuoteIntent({
      ...input,
      formData: formOf({ intent: "archiveQuote" }),
      intent: "archiveQuote",
      partAssetAdmin: async () => null,
    });
    expect(locationOf(res)).toBe("/quotes");
  });

  describe("an accepted quote", () => {
    const post = (fields: Record<string, string>, over = {}) => {
      const input = { ...base(), quote: makeQuote({ status: "Accepted", convertedToOrderId: 3, ...over }) };
      return runQuoteIntent({ ...input, formData: formOf(fields), intent: fields.intent });
    };

    it.each(
      EXPECTED_INTENTS.filter(
        (intent) => /^(add|promote|update|save|upload|delete|(archive|restore)Line)/.test(intent) && !/Note|Nda/.test(intent),
      ),
    )("cannot be changed by %s", async (intent) => {
      const res = await post({ intent });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/has been accepted/);
    });

    it.each(["deleteCadVersion", "deleteTechnicalDrawing"])("keeps its files from the admin's %s", async (operation) => {
      const res = await post({ intent: "partAssetAdmin", operation });
      expect((await res.json()).error).toMatch(/has been accepted/);
    });

    it("can still be duplicated, and converted while it has no order", async () => {
      expect(locationOf(await post({ intent: "duplicateQuote" }))).toBe("/quotes/8");
      const lineItems = [{ id: 1 }] as never;
      const res = await post({ intent: "updateStatus", status: "Accepted" }, { convertedToOrderId: null, lineItems });
      expect(locationOf(res)).toBe("/orders/25Z00001");
    });
  });

  describe.each(["RFQ", "Draft", "Sent", "Accepted", "Rejected", "Dropped", "Expired"] as const)("a quote in %s", (status) => {
    const post = (intent: string) =>
      runQuoteIntent({ ...base(), quote: makeQuote({ status }), formData: formOf({ intent }), intent });

    it.each([
      "addLineItem",
      "promoteLineItemToQuotePart",
      "updateLineItem",
      "archiveLineItem",
      "restoreLineItem",
      "savePriceCalculation",
      "updateQuotePartAttributes",
      "addDrawingToExistingPart",
      "deleteDrawing",
    ])("takes %s only while the page shows its lines as editable", async (intent) => {
      const { error } = await (await post(intent)).json();
      if (quoteSectionLocks(status).pricing) expect(error).toMatch(/Duplicate it to quote again|Revise Quote to move it back to Draft first/);
      // The empty form is refused later, by the intent itself.
      else expect(error).not.toMatch(/Draft|accepted/);
    });
  });

  it("a sent quote still takes files, a new expiry date and an NDA", async () => {
    const edits: Record<string, string>[] = [
      { intent: "updateValidUntil", validUntil: "2026-05-01" },
      { intent: "updateNdaRequired", ndaRequired: "true" },
    ];
    for (const fields of edits) {
      const input = { ...base(), quote: makeQuote({ status: "Sent" }) };
      const res = await runQuoteIntent({ ...input, formData: formOf(fields), intent: fields.intent });
      expect(res.status).toBe(200);
    }
    const res = await runQuoteIntent({ ...base(), quote: makeQuote({ status: "Sent" }), formData: formOf({}), intent: "uploadAttachment" });
    expect((await res.json()).error).not.toMatch(/Draft/);
  });

  it("turns a part-asset admin failure into a 500", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await runQuoteIntent({
      ...base(),
      formData: formOf({}),
      intent: "archiveQuote",
      partAssetAdmin: async () => {
        throw new Error("boom");
      },
    });
    expect(res.status).toBe(500);
    spy.mockRestore();
  });

  it("serves notes through the shared note intents", async () => {
    const input = base();
    vi.mocked(input.deps.notes.list).mockResolvedValue([{ id: "n1" }]);
    const res = await runQuoteIntent({
      ...input,
      formData: formOf({}),
      intent: "getNotes",
    });
    expect(input.deps.notes.list).toHaveBeenCalledWith("quote", "7");
    expect(await res.json()).toEqual({ notes: [{ id: "n1" }] });
  });
});
