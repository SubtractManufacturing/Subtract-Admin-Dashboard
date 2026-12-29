import "~/test/unlocked-stage";
/** Requires DATABASE_URL with the committed migrations applied. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { notifyNewActionItem } from "../action-item-discord.server";
vi.mock("../action-item-discord.server", () => ({ notifyNewActionItem: vi.fn() }));
import { eq, sql } from "drizzle-orm";

import { db } from "../db";
import { quotes, rfqImportLedger } from "../db/schema";
import { getEnv } from "../env.server";
import wordpressManifest from "./fixtures/wordpress-manifest.json";
import wordpressManifestV2 from "./fixtures/wordpress-manifest-v2.json";
import { createRfqImporter } from "./importer";
import {
  createPostgresRfqPersistence,
  resetRfqImportForRetryByReceiptKey,
} from "./postgres.server";
import { MemoryStorage } from "./test-support/memory-storage";
import { deleteTestOrganizations } from "~/test/seed-organizations";

/** Remove the Organizations intake created for a test email. */
async function deleteOrganizationsWithContactEmail(email: string) {
  const rows = (await db.execute(sql`
    select distinct oc.organization_id as id from organization_contacts oc
    join contacts c on c.id = oc.contact_id
    where lower(c.email) = ${email}
  `)) as unknown as Array<{ id: string }>;
  await deleteTestOrganizations(rows.map((row) => row.id));
}

describe("RFQ importer with Postgres persistence", () => {
  const postgresRfqPersistence = createPostgresRfqPersistence({
    attachmentBucket: "integration-test",
  });
  const receiptNumber = `TEST-RFQ-${randomUUID()}`;
  const sessionId = randomUUID();
  const partId = randomUUID();
  const uploadId = randomUUID();
  const secondPartId = randomUUID();
  const secondUploadId = randomUUID();
  const receiptKey = `intake/${sessionId}/meta/receipt.json`;
  const manifestKey = `intake/${sessionId}/meta/manifest.json`;
  const cadKey = `intake/${sessionId}/parts/${uploadId}_bracket.step`;
  const secondCadKey = `intake/${sessionId}/parts/${secondUploadId}_spacer.step`;
  const drawingKey = `intake/${sessionId}/drawings/${randomUUID()}_bracket.pdf`;
  const email = `${receiptNumber}@example.invalid`.toLowerCase();
  let quoteId: number | undefined;

  beforeAll(() => {
    if (!getEnv("DATABASE_URL")) {
      throw new Error("DATABASE_URL or DATABASE_URL_FILE is required");
    }
  });

  afterAll(async () => {
    if (quoteId) {
      await db.execute(sql`delete from action_items where entity_type = 'quote' and entity_id = ${String(quoteId)}`);
      await db.execute(sql`delete from event_logs where entity_type = 'quote' and entity_id = ${String(quoteId)}`);
      await db.execute(sql`delete from notes where entity_type = 'quote' and entity_id = ${String(quoteId)}`);
      await db.execute(sql`
        with deleted_drawings as (
          delete from quote_part_drawings
          where quote_part_id in (select id from quote_parts where quote_id = ${quoteId})
          returning attachment_id
        )
        delete from attachments where id in (select attachment_id from deleted_drawings)
      `);
      await db.execute(sql`delete from quote_attachments where quote_id = ${quoteId}`);
      await db.execute(sql`delete from quote_line_items where quote_id = ${quoteId}`);
      await db.execute(sql`delete from quote_parts where quote_id = ${quoteId}`);
      await db.execute(sql`delete from attachments where s3_key like ${`rfq-intake-archives/${receiptNumber}%`}`);
      await db.execute(sql`delete from rfq_import_ledger where receipt_number = ${receiptNumber}`);
      await db.delete(quotes).where(eq(quotes.id, quoteId));
      await deleteOrganizationsWithContactEmail(email);
    }
    await db.execute(sql`delete from action_items where entity_type = 'rfq_import' and entity_id = ${receiptKey}`);
    await db.execute(sql`delete from event_logs where entity_type = 'rfq_import' and entity_id = ${receiptKey}`);
    await db.execute(sql`delete from rfq_import_ledger where receipt_key = ${receiptKey}`);
  });

  it("atomically creates the normal Quote graph and remains idempotent", async () => {
    const storage = new MemoryStorage();
    storage.put(receiptKey, {
      receipt_number: receiptNumber,
      session_id: sessionId,
      submitted_at: "2026-09-21T11:00:00+00:00",
      manifest_key: manifestKey,
    });
    storage.put(manifestKey, {
      ...wordpressManifest,
      session_id: sessionId,
      contact: {
        first_name: "Grace",
        last_name: "Hopper",
        company: receiptNumber,
        email,
        phone: "5550100",
        phone_country_code: "1",
        job_title: null,
      },
      parts: [
        {
          ...wordpressManifest.parts[0],
          part_id: partId,
          quantity: 4,
          material: "7075",
          tolerance: "precision",
          target_unit_price: 99.5,
          part_file_key: cadKey,
          drawing_file_keys: [drawingKey],
          future_part_field: { retained: true },
        },
        {
          ...wordpressManifest.parts[1],
          part_id: secondPartId,
          part_file_key: secondCadKey,
          drawing_file_keys: [],
        },
      ],
      global: {
        ...wordpressManifest.global,
        required_delivery_date: "2026-10-15",
        lead_time_preference: "target_date",
        shipping_destination: { postal_code: "10001" },
        nda_required: true,
        notes: receiptNumber,
      },
    });
    storage.put(cadKey, "STEP", "application/step");
    storage.put(secondCadKey, "STEP", "application/step");
    storage.put(drawingKey, "%PDF-1.4", "application/pdf");
    storage.put(`intake/${sessionId}/meta/draft.json`, { draft: true });
    await postgresRfqPersistence.recordFailure({
      receipt: {
        receiptNumber: null,
        sessionId,
        receiptKey,
        manifestKey,
        submittedAt: "",
      },
      classification: "infrastructure",
      safeDetail: "Receipt temporarily unavailable",
      attemptCount: 1,
      nextAttemptAt: new Date("2026-09-20T00:00:00Z"),
      now: new Date("2026-09-20T00:00:00Z"),
    });
    const importer = createRfqImporter({
      ...storage.buckets,
      persistence: postgresRfqPersistence,
      queue: { async enqueue() {}, async enqueueDerivedAssets() {} },
      now: () => new Date("2026-09-21T00:00:00Z"),
    });

    const outcome = await importer.importReceipt(receiptKey);
    expect(outcome.status).toBe("completed");
    quoteId = outcome.status === "completed" ? outcome.quoteId : undefined;

    const [graph] = await db.execute<{
      source_receipt_number: string;
      created_by_id: string;
      nda_required: boolean;
      part_count: number;
      quantity: number;
      unit_price: string;
      archive_count: number;
      drawing_count: number;
      customer_email: string;
      part_specifications: { future_part_field?: { retained?: boolean } };
      note_content: string;
    }>(sql`
      select q.source_receipt_number, q.created_by_id, q.nda_required, c.email customer_email,
        (select count(*)::int from quote_parts where quote_id = q.id) part_count,
        (select quantity from quote_line_items where quote_id = q.id limit 1) quantity,
        (select unit_price from quote_line_items where quote_id = q.id limit 1) unit_price,
        (select specifications from quote_parts where quote_id = q.id limit 1) part_specifications,
        (select count(*)::int from quote_part_drawings qpd join quote_parts qp on qp.id = qpd.quote_part_id where qp.quote_id = q.id) drawing_count,
        (select count(*)::int from quote_attachments qa join attachments a on a.id = qa.attachment_id where qa.quote_id = q.id and a.is_protected) archive_count,
        (select content from notes where entity_type = 'quote' and entity_id = q.id::text limit 1) note_content
      from quotes q
      join accounts a on a.id = q.customer_account_id
      join organization_contacts oc on oc.organization_id = a.organization_id and oc.is_primary
      join contacts c on c.id = oc.contact_id
      where q.id = ${quoteId!}
    `);
    const [metadataRow] = await db.execute<{ creation_metadata: { contact?: { email?: string } } | null }>(sql`
      select creation_metadata from quotes where id = ${quoteId!}
    `);
    expect(metadataRow?.creation_metadata?.contact?.email).toBe(email);

    expect(graph).toMatchObject({
      source_receipt_number: receiptNumber,
      created_by_id: "system",
      nda_required: true,
      customer_email: email,
      part_count: 2,
      quantity: 4,
      unit_price: "0.00",
      drawing_count: 1,
      archive_count: 1,
    });
    expect(graph.part_specifications.future_part_field).toEqual({ retained: true });
    expect(graph.note_content).toContain("Requested delivery date: 2026-10-15");
    expect(graph.note_content).toContain("Quote requested at: 2026-09-21T11:00:00+00:00");
    expect(graph.note_content).toContain("Lead-time preference: target_date");
    expect([...storage.objects.keys()].some((key) => key.startsWith(`intake/${sessionId}/`))).toBe(false);
    expect(storage.canonicalObjects.has(`rfq-intake-archives/${receiptNumber}.zip`)).toBe(true);

    const [promoted] = await db.execute<{
      receipt_number: string;
      failure_entity_id: string;
      failure_status: string;
    }>(sql`
      select ledger.receipt_number,
        failure.entity_id failure_entity_id,
        failure.status failure_status
      from rfq_import_ledger ledger
      join action_items failure
        on failure.type = 'rfq_import_failure'
        and failure.entity_type = 'rfq_import'
        and failure.entity_id = ledger.receipt_key
      where ledger.receipt_key = ${receiptKey}
    `);
    expect(promoted).toMatchObject({
      receipt_number: receiptNumber,
      failure_entity_id: receiptKey,
      failure_status: "resolved",
    });

    await expect(importer.importReceipt(receiptKey)).resolves.toMatchObject({
      status: "already_completed",
      quoteId,
    });
  });

  it("persists a validation failure as permanent_failure with safe detail", async () => {
    const failureReceiptNumber = `TEST-INVALID-${randomUUID()}`;
    const failureSessionId = randomUUID();
    const failureReceiptKey = `intake/${failureSessionId}/meta/receipt.json`;
    const failureManifestKey = `intake/${failureSessionId}/meta/manifest.json`;
    const storage = new MemoryStorage();
    storage.put(failureReceiptKey, {
      receipt_number: failureReceiptNumber,
      session_id: failureSessionId,
      submitted_at: "2026-09-22T19:00:00+00:00",
      manifest_key: failureManifestKey,
    });
    storage.put(failureManifestKey, {
      ...wordpressManifest,
      session_id: failureSessionId,
      contact: {
        ...wordpressManifest.contact,
        email: `${failureReceiptNumber}@example.invalid`,
      },
      parts: wordpressManifest.parts.map((part) => ({
        ...part,
        part_id: randomUUID(),
        part_file_key: undefined,
        drawing_file_keys: [],
      })),
    });
    const importer = createRfqImporter({
      ...storage.buckets,
      persistence: postgresRfqPersistence,
      queue: { async enqueue() {}, async enqueueDerivedAssets() {} },
      now: () => new Date("2026-09-22T20:00:00Z"),
    });

    try {
      await expect(importer.importReceipt(failureReceiptKey)).resolves.toMatchObject({
        status: "permanent_failure",
        classification: "validation",
      });
      const [ledger] = await db
        .select({
          status: rfqImportLedger.status,
          errorDetail: rfqImportLedger.errorDetail,
          firstFailureAt: rfqImportLedger.firstFailureAt,
          processingStartedAt: rfqImportLedger.processingStartedAt,
        })
        .from(rfqImportLedger)
        .where(eq(rfqImportLedger.receiptKey, failureReceiptKey));
      expect(ledger).toMatchObject({
        status: "permanent_failure",
        errorDetail: "part file key is required",
        processingStartedAt: null,
      });
      expect(ledger.firstFailureAt).toEqual(new Date("2026-09-22T20:00:00Z"));
    } finally {
      await db.execute(sql`delete from action_items where entity_type = 'rfq_import' and entity_id = ${failureReceiptKey}`);
      await db.execute(sql`delete from event_logs where entity_type = 'rfq_import' and entity_id = ${failureReceiptKey}`);
      await db.execute(sql`delete from rfq_import_ledger where receipt_key = ${failureReceiptKey}`);
    }
  });

  it(
    "advances backoff for transient receipt read failures before claim",
    async () => {
      const backoffSessionId = randomUUID();
      vi.mocked(notifyNewActionItem).mockClear();
      const backoffReceiptKey = `intake/${backoffSessionId}/meta/receipt.json`;
      const retryDelaysMs = [
        60_000,
        5 * 60_000,
        15 * 60_000,
        60 * 60_000,
        6 * 60 * 60_000,
        24 * 60 * 60_000,
        72 * 60 * 60_000,
      ] as const;
      let now = new Date("2026-09-21T00:00:00Z");
      const storage = new MemoryStorage();
      storage.readJson = async () => {
        throw new Error("S3 temporarily unavailable");
      };

      try {
        for (let attempt = 1; attempt <= retryDelaysMs.length; attempt += 1) {
          const importer = createRfqImporter({
            ...storage.buckets,
            persistence: postgresRfqPersistence,
            queue: { async enqueue() {}, async enqueueDerivedAssets() {} },
            now: () => now,
          });
          const outcome = await importer.importReceipt(backoffReceiptKey);
          expect(outcome).toMatchObject({
            status: "retry_scheduled",
            nextAttemptAt: new Date(
              now.getTime() + retryDelaysMs[attempt - 1]!,
            ),
          });
          const [ledger] = await db
            .select({
              attemptCount: rfqImportLedger.attemptCount,
              receiptNumber: rfqImportLedger.receiptNumber,
              status: rfqImportLedger.status,
            })
            .from(rfqImportLedger)
            .where(eq(rfqImportLedger.receiptKey, backoffReceiptKey));
          expect(ledger).toMatchObject({
            attemptCount: attempt,
            receiptNumber: null,
            status: "retry_scheduled",
          });
          now =
            outcome.status === "retry_scheduled" ? outcome.nextAttemptAt : now;
        }

        const importer = createRfqImporter({
          ...storage.buckets,
          persistence: postgresRfqPersistence,
          queue: { async enqueue() {}, async enqueueDerivedAssets() {} },
          now: () => now,
        });
        await expect(
          importer.importReceipt(backoffReceiptKey),
        ).resolves.toMatchObject({
          status: "permanent_failure",
          classification: "retry_exhausted",
        });
        const [ledger] = await db
          .select({
            attemptCount: rfqImportLedger.attemptCount,
            status: rfqImportLedger.status,
            nextAttemptAt: rfqImportLedger.nextAttemptAt,
          })
          .from(rfqImportLedger)
          .where(eq(rfqImportLedger.receiptKey, backoffReceiptKey));
        expect(ledger).toMatchObject({
          attemptCount: retryDelaysMs.length + 1,
          status: "permanent_failure",
          nextAttemptAt: null,
        });
        expect(notifyNewActionItem).toHaveBeenCalledTimes(1);
      } finally {
        await db.execute(sql`delete from action_items where entity_type = 'rfq_import' and entity_id = ${backoffReceiptKey}`);
        await db.execute(sql`delete from event_logs where entity_type = 'rfq_import' and entity_id = ${backoffReceiptKey}`);
        await db.execute(sql`delete from rfq_import_ledger where receipt_key = ${backoffReceiptKey}`);
      }
    },
    15_000,
  );

  it("Retry Now resets backoff and bypasses cooldown for receipt read failures", async () => {
    const retrySessionId = randomUUID();
    const retryReceiptKey = `intake/${retrySessionId}/meta/receipt.json`;
    let now = new Date("2026-09-21T00:00:00Z");
    const storage = new MemoryStorage();
    storage.readJson = async () => {
      throw new Error("S3 temporarily unavailable");
    };

    try {
      const importer = createRfqImporter({
        ...storage.buckets,
        persistence: postgresRfqPersistence,
        queue: { async enqueue() {}, async enqueueDerivedAssets() {} },
        now: () => now,
      });
      await expect(importer.importReceipt(retryReceiptKey)).resolves.toMatchObject({
        status: "retry_scheduled",
        nextAttemptAt: new Date("2026-09-21T00:01:00Z"),
      });

      now = new Date("2026-09-21T00:00:30Z");
      await expect(importer.importReceipt(retryReceiptKey)).resolves.toMatchObject({
        status: "already_processing",
      });

      const resetAt = new Date("2026-09-21T00:00:45Z");
      await expect(resetRfqImportForRetryByReceiptKey(retryReceiptKey, resetAt)).resolves.toBe(
        retryReceiptKey,
      );
      now = resetAt;
      await expect(importer.importReceipt(retryReceiptKey)).resolves.toMatchObject({
        status: "retry_scheduled",
        nextAttemptAt: new Date("2026-09-21T00:01:45Z"),
      });
      const [ledger] = await db
        .select({ attemptCount: rfqImportLedger.attemptCount })
        .from(rfqImportLedger)
        .where(eq(rfqImportLedger.receiptKey, retryReceiptKey));
      expect(ledger?.attemptCount).toBe(1);
    } finally {
      await db.execute(sql`delete from action_items where entity_type = 'rfq_import' and entity_id = ${retryReceiptKey}`);
      await db.execute(sql`delete from event_logs where entity_type = 'rfq_import' and entity_id = ${retryReceiptKey}`);
      await db.execute(sql`delete from rfq_import_ledger where receipt_key = ${retryReceiptKey}`);
    }
  });

  it("persists manifest v2 finish, material, and literal tolerance on quote parts", async () => {
    const v2ReceiptNumber = `TEST-RFQ-V2-${randomUUID()}`;
    const v2SessionId = randomUUID();
    const v2PartId = randomUUID();
    const v2SecondPartId = randomUUID();
    const v2UploadId = randomUUID();
    const v2SecondUploadId = randomUUID();
    const v2ReceiptKey = `intake/${v2SessionId}/meta/receipt.json`;
    const v2ManifestKey = `intake/${v2SessionId}/meta/manifest.json`;
    const v2CadKey = `intake/${v2SessionId}/parts/${v2UploadId}_bracket.step`;
    const v2SecondCadKey = `intake/${v2SessionId}/parts/${v2SecondUploadId}_housing.step`;
    const v2DrawingKey = `intake/${v2SessionId}/drawings/${randomUUID()}_drawing.pdf`;
    const v2Email = `${v2ReceiptNumber}@example.invalid`.toLowerCase();
    let v2QuoteId: number | undefined;

    const storage = new MemoryStorage();
    storage.put(v2ReceiptKey, {
      receipt_number: v2ReceiptNumber,
      session_id: v2SessionId,
      submitted_at: "2026-09-21T11:00:00+00:00",
      manifest_key: v2ManifestKey,
    });
    storage.put(v2ManifestKey, {
      ...wordpressManifestV2,
      session_id: v2SessionId,
      contact: {
        ...wordpressManifestV2.contact,
        email: v2Email,
      },
      parts: [
        {
          ...wordpressManifestV2.parts[0],
          part_id: v2PartId,
          part_file_key: v2CadKey,
          drawing_file_keys: [v2DrawingKey],
        },
        {
          ...wordpressManifestV2.parts[1],
          part_id: v2SecondPartId,
          part_file_key: v2SecondCadKey,
        },
      ],
    });
    storage.put(v2CadKey, "STEP", "application/step");
    storage.put(v2SecondCadKey, "STEP", "application/step");
    storage.put(v2DrawingKey, "%PDF-1.4", "application/pdf");

    try {
      const importer = createRfqImporter({
        ...storage.buckets,
        persistence: postgresRfqPersistence,
        queue: { async enqueue() {}, async enqueueDerivedAssets() {} },
        now: () => new Date("2026-09-21T00:00:00Z"),
      });
      const outcome = await importer.importReceipt(v2ReceiptKey);
      expect(outcome.status).toBe("completed");
      v2QuoteId = outcome.status === "completed" ? outcome.quoteId : undefined;

      const [partRows] = await db.execute<{
        material: string | null;
        finish: string | null;
        tolerance: string | null;
        description: string | null;
      }>(sql`
        select material, finish, tolerance, description
        from quote_parts
        where quote_id = ${v2QuoteId!}
        order by part_number
      `);
      expect(partRows).toMatchObject({
        material: "6061-T6 Aluminum",
        finish: "Anodize Type II - Black",
        tolerance: '+/- 0.005"',
      });
      expect(partRows.description).toContain("Threads / features");
      expect(partRows.description).not.toContain("Deburr all edges");
      expect(partRows.description).not.toContain("Primary tolerance");

      const [lineItemRow] = await db.execute<{
        notes: string | null;
        description: string | null;
      }>(sql`
        select notes, description
        from quote_line_items
        where quote_id = ${v2QuoteId!}
        order by sort_order
        limit 1
      `);
      expect(lineItemRow.notes).toBe("Deburr all edges");
      expect(lineItemRow.description).toContain("Threads / features");
      expect(lineItemRow.description).not.toContain("Deburr all edges");

      const [secondPart] = await db.execute<{
        material: string | null;
        finish: string | null;
        tolerance: string | null;
      }>(sql`
        select material, finish, tolerance
        from quote_parts
        where quote_id = ${v2QuoteId!}
        order by part_number
        offset 1
        limit 1
      `);
      expect(secondPart).toMatchObject({
        material: "Acetal - Natural",
        finish: null,
        tolerance: '+/- 0.010"',
      });
    } finally {
      await db.execute(sql`delete from action_items where entity_type = 'rfq_import' and entity_id = ${v2ReceiptKey}`);
      await db.execute(sql`delete from event_logs where entity_type = 'rfq_import' and entity_id = ${v2ReceiptKey}`);
      await db.execute(sql`delete from rfq_import_ledger where receipt_key = ${v2ReceiptKey}`);
      if (v2QuoteId) {
        await db.execute(
          sql`delete from action_items where entity_type = 'quote' and entity_id = ${String(v2QuoteId)}`,
        );
        await db.execute(
          sql`delete from event_logs where entity_type = 'quote' and entity_id = ${String(v2QuoteId)}`,
        );
        await db.execute(sql`delete from notes where entity_type = 'quote' and entity_id = ${String(v2QuoteId)}`);
        await db.execute(sql`
          with deleted_drawings as (
            delete from quote_part_drawings
            where quote_part_id in (select id from quote_parts where quote_id = ${v2QuoteId})
            returning attachment_id
          )
          delete from attachments where id in (select attachment_id from deleted_drawings)
        `);
        await db.execute(sql`delete from quote_attachments where quote_id = ${v2QuoteId}`);
        await db.execute(sql`delete from quote_line_items where quote_id = ${v2QuoteId}`);
        await db.execute(sql`delete from quote_parts where quote_id = ${v2QuoteId}`);
        await db.execute(
          sql`delete from attachments where s3_key like ${`rfq-intake-archives/${v2ReceiptNumber}%`}`,
        );
        await db.execute(sql`delete from quotes where id = ${v2QuoteId}`);
        await deleteOrganizationsWithContactEmail(v2Email);
      }
    }
  });

  it("reclaims an abandoned processing lease", async () => {
    const staleReceiptNumber = `TEST-STALE-${randomUUID()}`;
    const staleSessionId = randomUUID();
    const staleReceiptKey = `intake/${staleSessionId}/meta/receipt.json`;
    const now = new Date("2026-09-21T12:00:00Z");
    await db.insert(rfqImportLedger).values({
      receiptNumber: staleReceiptNumber,
      sessionId: staleSessionId,
      receiptKey: staleReceiptKey,
      status: "processing",
      attemptCount: 1,
      processingStartedAt: new Date("2026-09-21T00:00:00Z"),
    });

    try {
      await expect(
        postgresRfqPersistence.claimImport(
          {
            receiptNumber: staleReceiptNumber,
            sessionId: staleSessionId,
            receiptKey: staleReceiptKey,
            manifestKey: `intake/${staleSessionId}/meta/manifest.json`,
            submittedAt: "",
          },
          now,
        ),
      ).resolves.toEqual({
        kind: "claimed",
        attemptCount: 2,
        receivedEventId: null,
      });
    } finally {
      await db
        .delete(rfqImportLedger)
        .where(eq(rfqImportLedger.receiptNumber, staleReceiptNumber));
    }
  });
});
