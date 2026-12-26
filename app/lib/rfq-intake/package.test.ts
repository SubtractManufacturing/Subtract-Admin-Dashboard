import { describe, expect, it } from "vitest";

import wordpressManifest from "./fixtures/wordpress-manifest.json";
import wordpressManifestV2 from "./fixtures/wordpress-manifest-v2.json";
import wordpressManifestV3 from "./fixtures/wordpress-manifest-v3.json";
import wordpressReceipt from "./fixtures/wordpress-receipt.json";
import {
  composeIntakeFinish,
  composeIntakeMaterial,
  IntakeValidationError,
  parseManifest,
  parseReceipt,
  quoteIntakeNote,
} from "./package";
import { buildRfqIntakeCreationMetadata } from "~/lib/quotes/creation-metadata";
import type { ReceiptPointer } from "./types";

const RECEIPT_KEY = wordpressReceipt.manifest_key.replace(
  "meta/manifest.json",
  "meta/receipt.json",
);

function receiptPointer(overrides: Partial<ReceiptPointer> = {}): ReceiptPointer {
  return {
    receiptNumber: wordpressReceipt.receipt_number,
    sessionId: wordpressReceipt.session_id,
    receiptKey: RECEIPT_KEY,
    manifestKey: wordpressReceipt.manifest_key,
    submittedAt: wordpressReceipt.submitted_at,
    ...overrides,
  };
}

describe("parseReceipt", () => {
  it("accepts the WordPress receipt contract", () => {
    expect(parseReceipt(wordpressReceipt, RECEIPT_KEY)).toEqual({
      receiptNumber: "RFQ-20260930-000042",
      sessionId: "550e8400-e29b-41d4-a716-446655440000",
      receiptKey: RECEIPT_KEY,
      manifestKey: wordpressReceipt.manifest_key,
      submittedAt: "2026-09-30T01:04:05+00:00",
    });
  });

  it("rejects a receipt without submitted_at", () => {
    const receipt = { ...wordpressReceipt };
    delete (receipt as { submitted_at?: string }).submitted_at;
    expect(() => parseReceipt(receipt, RECEIPT_KEY)).toThrow(IntakeValidationError);
  });
});

describe("composeIntakeFinish", () => {
  it("joins finish segments with dashes", () => {
    expect(
      composeIntakeFinish({
        finish: "Cerakote",
        finishColor: "Burnt Bronze",
        finishSpecification: null,
      }),
    ).toBe("Cerakote - Burnt Bronze");
  });
});

describe("composeIntakeMaterial", () => {
  it("appends plastic color to material", () => {
    expect(composeIntakeMaterial("Acetal", "Black")).toBe("Acetal - Black");
  });
});

describe("parseManifest", () => {
  it("accepts the WordPress manifest contract and formats phone with country code", () => {
    const manifest = parseManifest(wordpressManifest, receiptPointer());
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.contact.phone).toBe("+15551234567");
    expect(manifest.parts).toHaveLength(2);
    expect(manifest.parts[0].drawings).toHaveLength(2);
    expect(manifest.parts[1].drawings).toHaveLength(0);
    expect(manifest.parts[1].customerNotes).toBe("Rush review");
    expect(manifest.parts[0].note).toContain("Target price: 12.5");
    expect(manifest.ndaRequired).toBe(false);
    expect(manifest.leadTimePreference).toBe("standard");
  });

  it("rejects phone without a country code", () => {
    expect(() =>
      parseManifest(
        {
          ...wordpressManifest,
          contact: { ...wordpressManifest.contact, phone_country_code: null },
        },
        receiptPointer(),
      ),
    ).toThrow(/country code/i);
  });

  it("rejects a non-boolean nda_required", () => {
    expect(() =>
      parseManifest(
        {
          ...wordpressManifest,
          global: { ...wordpressManifest.global, nda_required: "false" },
        },
        receiptPointer(),
      ),
    ).toThrow(/nda required must be a boolean/i);
  });

  it("rejects drawing keys outside the drawings folder", () => {
    expect(() =>
      parseManifest(
        {
          ...wordpressManifest,
          parts: [
            {
              ...wordpressManifest.parts[0],
              drawing_file_keys: [wordpressManifest.parts[0].part_file_key],
            },
          ],
        },
        receiptPointer(),
      ),
    ).toThrow(/drawings folder/i);
  });

  it("rejects CAD keys outside the parts folder", () => {
    expect(() =>
      parseManifest(
        {
          ...wordpressManifest,
          parts: [
            {
              ...wordpressManifest.parts[0],
              part_file_key: wordpressManifest.parts[0].drawing_file_keys[0],
            },
          ],
        },
        receiptPointer(),
      ),
    ).toThrow(/parts folder/i);
  });

  it("preserves unknown tolerance values verbatim", () => {
    const manifest = parseManifest(
      {
        ...wordpressManifest,
        parts: [{ ...wordpressManifest.parts[0], tolerance: "no_rush" }],
      },
      receiptPointer(),
    );
    expect(manifest.parts[0].tolerance).toBe("no_rush");
    expect(manifest.parts[0].note).toContain("Primary tolerance: no_rush");
  });

  it("labels custom tolerance detail in the part note", () => {
    const manifest = parseManifest(
      {
        ...wordpressManifest,
        parts: [
          {
            ...wordpressManifest.parts[0],
            tolerance: "custom",
            tolerance_detail: "+/- 0.002 in",
          },
        ],
      },
      receiptPointer(),
    );
    expect(manifest.parts[0].note).toContain("Custom tolerance: +/- 0.002 in");
  });

  it("rejects unsupported manifest versions", () => {
    expect(() =>
      parseManifest({ ...wordpressManifest, manifest_version: 4 }, receiptPointer()),
    ).toThrow(/manifest version 4 is not supported/i);
  });

  it("parses manifest v3 with customer reference and no PO field", () => {
    const manifest = parseManifest(wordpressManifestV3, receiptPointer());
    expect(manifest.manifestVersion).toBe(3);
    expect(manifest.referenceNumber).toBe("CUST-REF-9911");
    expect(manifest.poNumber).toBeNull();
    expect(manifest.parts[0]).toMatchObject({
      material: "6061-T6 Aluminum",
      finish: "Anodize Type II - Black",
      tolerance: '+/- 0.005"',
    });

    const metadata = buildRfqIntakeCreationMetadata(manifest, receiptPointer());
    expect(metadata.referenceNumber).toBe("CUST-REF-9911");
    expect(metadata.poNumber).toBe("");

    const note = quoteIntakeNote(manifest, receiptPointer());
    expect(note).toContain("Customer reference: CUST-REF-9911");
    expect(note).not.toContain("PO number:");
  });

  it("accepts manifest v3 with null reference_number", () => {
    const manifest = parseManifest(
      {
        ...wordpressManifestV3,
        global: { ...wordpressManifestV3.global, reference_number: null },
      },
      receiptPointer(),
    );
    expect(manifest.referenceNumber).toBeNull();
    expect(quoteIntakeNote(manifest, receiptPointer())).not.toContain("Customer reference:");
  });

  it("does not map po_number on manifest v3", () => {
    const manifest = parseManifest(
      {
        ...wordpressManifestV3,
        global: {
          ...wordpressManifestV3.global,
          po_number: "SHOULD-NOT-MAP",
        },
      },
      receiptPointer(),
    );
    expect(manifest.poNumber).toBeNull();
    expect(quoteIntakeNote(manifest, receiptPointer())).not.toContain("PO number:");
  });

  it("keeps PO number mapping for manifest v2", () => {
    const manifest = parseManifest(
      {
        ...wordpressManifestV2,
        global: { ...wordpressManifestV2.global, po_number: "PO-7788" },
      },
      receiptPointer(),
    );
    expect(manifest.manifestVersion).toBe(2);
    expect(manifest.poNumber).toBe("PO-7788");
    expect(manifest.referenceNumber).toBeNull();
    expect(quoteIntakeNote(manifest, receiptPointer())).toContain("PO number: PO-7788");
  });

  it("parses manifest v2 with composed finish, material, and slim notes", () => {
    const manifest = parseManifest(wordpressManifestV2, receiptPointer());
    expect(manifest.manifestVersion).toBe(2);
    expect(manifest.parts[0]).toMatchObject({
      material: "6061-T6 Aluminum",
      finish: "Anodize Type II - Black",
      tolerance: '+/- 0.005"',
    });
    expect(manifest.parts[0].note).toBe(
      [
        "Threads / features: 4-40 helicoils",
        "Target price: 12.5",
      ].join("\n"),
    );
    expect(manifest.parts[0].customerNotes).toBe("Deburr all edges");
    expect(manifest.parts[0].note).not.toContain("Material:");
    expect(manifest.parts[0].note).not.toContain("Primary tolerance");

    expect(manifest.parts[1]).toMatchObject({
      material: "Acetal - Natural",
      finish: null,
      tolerance: '+/- 0.010"',
    });
    expect(manifest.parts[1].note).toBe("");
  });

  it("does not require tolerance detail for custom in manifest v2", () => {
    const manifest = parseManifest(
      {
        ...wordpressManifestV2,
        parts: [
          {
            ...wordpressManifestV2.parts[0],
            tolerance: "+/- 0.00394\"",
            tolerance_detail: null,
          },
        ],
      },
      receiptPointer(),
    );
    expect(manifest.parts[0].tolerance).toBe('+/- 0.00394"');
  });
});

describe("quoteIntakeNote", () => {
  it("includes job title and quote requested at from the receipt", () => {
    const manifest = parseManifest(
      {
        ...wordpressManifest,
        contact: { ...wordpressManifest.contact, job_title: "Buyer" },
      },
      receiptPointer(),
    );
    const note = quoteIntakeNote(manifest, receiptPointer());
    expect(note).toContain("Job title: Buyer");
    expect(note).toContain("Quote requested at: 2026-09-30T01:04:05+00:00");
    expect(note).toContain("Lead-time preference: standard");
  });
});

describe("submissions the website should never send", () => {
  const session = wordpressReceipt.session_id;
  const [firstPart, secondPart] = wordpressManifest.parts;

  it.each([
    ["is not an object", [], "validation"],
    ["has no session", { ...wordpressReceipt, session_id: undefined }, "validation"],
    ["has a session that is not a UUID", { ...wordpressReceipt, session_id: "../other" }, "validation"],
    ["has a receipt number with a path in it", { ...wordpressReceipt, receipt_number: "../RFQ-1" }, "security"],
    ["has a receipt number over 128 characters", { ...wordpressReceipt, receipt_number: "R".repeat(129) }, "security"],
    ["points at another session's manifest", { ...wordpressReceipt, manifest_key: "intake/other/meta/manifest.json" }, "security"],
    ["climbs out of its own folder", { ...wordpressReceipt, manifest_key: `intake/${session}/../x/meta/manifest.json` }, "security"],
    ["points at a file that is not the manifest", { ...wordpressReceipt, manifest_key: `intake/${session}/parts/a.step` }, "security"],
  ])("refuses a receipt that %s", (_case, receipt, classification) => {
    expect(() => parseReceipt(receipt, RECEIPT_KEY)).toThrow(expect.objectContaining({ classification }));
  });

  it("refuses a receipt stored under another session's key", () => {
    expect(() => parseReceipt(wordpressReceipt, `intake/${firstPart.part_id}/meta/receipt.json`)).toThrow(
      expect.objectContaining({ classification: "security" }),
    );
  });

  const withPart = (change: object) => ({ ...wordpressManifest, parts: [{ ...firstPart, ...change }] });
  const withContact = (change: object) => ({ ...wordpressManifest, contact: { ...wordpressManifest.contact, ...change } });
  const withGlobal = (change: object) => ({ ...wordpressManifest, global: { ...wordpressManifest.global, ...change } });

  it.each<[string, unknown, RegExp, ("validation" | "security")?]>([
    ["is null", null, /manifest must be an object/],
    ["belongs to another session", { ...wordpressManifest, session_id: firstPart.part_id }, /sessions do not match/, "security"],
    ["has a version that is not a number", { ...wordpressManifest, manifest_version: "2" }, /version must be an integer/],
    ["has no parts", { ...wordpressManifest, parts: [] }, /at least one part/],
    ["lists one part twice", { ...wordpressManifest, parts: [firstPart, { ...secondPart, part_id: firstPart.part_id.toUpperCase() }] }, /duplicate part IDs/],
    ["has a part ID that is not a UUID", withPart({ part_id: "1" }), /part ID must be a UUID/],
    ["asks for zero parts", withPart({ quantity: 0 }), /positive integer/],
    ["asks for a negative number of parts", withPart({ quantity: -1 }), /positive integer/],
    ["asks for one and a half parts", withPart({ quantity: 1.5 }), /positive integer/],
    ["sends the quantity as text", withPart({ quantity: "5" }), /positive integer/],
    ["has no CAD file", withPart({ part_file_key: " " }), /part file key is required/],
    ["has no list of drawings", withPart({ drawing_file_keys: null }), /must be an array/],
    ["sends the target price as text", withPart({ target_unit_price: "12" }), /target unit price/],
    ["has no material", withPart({ material: " " }), /material is required/],
    ["picks a custom tolerance without saying which", withPart({ tolerance: "custom", tolerance_detail: "" }), /tolerance detail is required/],
    ["has no tolerance (version 2)", { ...wordpressManifestV2, parts: [{ ...wordpressManifestV2.parts[0], tolerance: " " }] }, /tolerance is required/],
    ["takes a CAD file from another session", withPart({ part_file_key: `intake/${firstPart.part_id}/parts/a.step` }), /escapes the intake session/, "security"],
    ["climbs out of the session for its CAD file", withPart({ part_file_key: `intake/${session}/parts/../../x.step` }), /escapes the intake session/, "security"],
    ["names a file with a line break", withPart({ part_file_key: `intake/${session}/parts/a\n.step` }), /filename is unsafe/, "security"],
    ["has no customer email", withContact({ email: "" }), /contact email is required/],
    ["has a phone with letters", withContact({ phone: "555-CALL" }), /digits only/],
    ["has a phone that is a number", withContact({ phone: 5551234567 }), /phone must be a string/],
    ["has a job title that is not text", withContact({ job_title: 7 }), /job title must be a string or null/],
    ["does not say whether an NDA is needed", withGlobal({ nda_required: undefined }), /nda required must be a boolean/],
    ["has no destination", withGlobal({ shipping_destination: null }), /shipping destination must be an object/],
  ])("refuses a manifest that %s", (_case, manifest, message, classification = "validation") => {
    const parse = () => parseManifest(manifest, receiptPointer());
    expect(parse).toThrow(message);
    expect(parse).toThrow(expect.objectContaining({ classification }));
  });

  it("keeps form fields it does not know in the part note, so nothing the customer said is lost", () => {
    const { parts } = parseManifest(
      withPart({ coating_test: { hours: 48 }, zinc: true, empty: "", missing: null }),
      receiptPointer(),
    );
    const extra = parts[0].note.split("\n").filter((line) => line.startsWith("Additional"));
    expect(extra).toEqual(['Additional coating_test: {"hours":48}', "Additional zinc: true"]);
  });
});
