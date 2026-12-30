/**
 * WordPress RFQ submissions in the real intake bucket, and removal of every
 * row an import creates.
 */
import { randomUUID } from "node:crypto";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll } from "vitest";

import { db } from "~/lib/db";
import { actionItems, attachments, quotes, rfqImportLedger, sentEmails } from "~/lib/db/schema";
import wordpressManifest from "~/lib/rfq-intake/fixtures/wordpress-manifest-v3.json";
import { getIntakeS3Client, getIntakeS3Config } from "~/lib/rfq-intake/intake-s3.server";
import { awsRfqIntakeStorage } from "~/lib/rfq-intake/storage.server";
import { deleteTestOrganizations } from "./seed-organizations";

export async function putIntakeObject(key: string, body: unknown, contentType = "application/json") {
  await getIntakeS3Client().send(
    new PutObjectCommand({
      Bucket: getIntakeS3Config().bucket,
      Key: key,
      Body: typeof body === "string" ? body : JSON.stringify(body),
      ContentType: contentType,
    }),
  );
}

export type Submission = {
  sessionId: string;
  receiptKey: string;
  receiptNumber: string;
  email: string;
  cadKey: string;
  drawingKey: string;
};

export function newSubmission(overrides: Partial<Submission> = {}): Submission {
  const sessionId = randomUUID();
  const id = sessionId.slice(0, 8);
  return {
    sessionId,
    receiptKey: `intake/${sessionId}/meta/receipt.json`,
    receiptNumber: `TEST-${sessionId}`,
    email: `grace-${id}@navy.example`,
    cadKey: `intake/${sessionId}/parts/${randomUUID()}_bracket.step`,
    drawingKey: `intake/${sessionId}/drawings/${randomUUID()}_bracket.pdf`,
    ...overrides,
  };
}

export const receiptFor = (submission: Submission) => ({
  receipt_number: submission.receiptNumber,
  session_id: submission.sessionId,
  submitted_at: "2026-09-21T11:00:00+00:00",
  manifest_key: `intake/${submission.sessionId}/meta/manifest.json`,
});

export const manifestFor = (submission: Submission, contact: Record<string, unknown> = {}) => ({
  ...wordpressManifest,
  session_id: submission.sessionId,
  contact: {
    ...wordpressManifest.contact,
    first_name: "Grace",
    last_name: "Hopper",
    company: `Navy ${submission.sessionId.slice(0, 8)}`,
    email: submission.email,
    ...contact,
  },
  parts: [
    {
      ...wordpressManifest.parts[0],
      part_id: randomUUID(),
      part_file_key: submission.cadKey,
      drawing_file_keys: [submission.drawingKey],
    },
  ],
});

export function rfqSubmissions() {
  const submissions: Submission[] = [];

  const track = (submission: Submission) => {
    submissions.push(submission);
    return submission;
  };

  afterAll(async () => {
    const keys = submissions.map((submission) => submission.receiptKey);
    if (keys.length === 0) return;
    const ledgers = await db.select().from(rfqImportLedger).where(inArray(rfqImportLedger.receiptKey, keys));
    const byNumber = await db
      .select({ id: quotes.id })
      .from(quotes)
      .where(inArray(quotes.sourceReceiptNumber, submissions.map((submission) => submission.receiptNumber)));
    await db.delete(actionItems).where(inArray(actionItems.entityId, keys));
    await db.execute(sql`delete from event_logs where entity_type = 'rfq_import' and entity_id = any(${sql.param(keys)}::text[])`);
    await db.delete(rfqImportLedger).where(inArray(rfqImportLedger.receiptKey, keys));
    const quoteIds = [...new Set([...ledgers.map((row) => row.quoteId), ...byNumber.map((row) => row.id)])];
    for (const quoteId of quoteIds) {
      if (quoteId === null) continue;
      const entityId = String(quoteId);
      await db.delete(sentEmails).where(eq(sentEmails.quoteId, quoteId));
      await db.execute(sql`delete from action_items where entity_type = 'quote' and entity_id = ${entityId}`);
      await db.execute(sql`delete from event_logs where entity_type = 'quote' and entity_id = ${entityId}`);
      await db.execute(sql`delete from notes where entity_type = 'quote' and entity_id = ${entityId}`);
      const files = (await db.execute(sql`
        with drawings as (
          delete from quote_part_drawings
          where quote_part_id in (select id from quote_parts where quote_id = ${quoteId}) returning attachment_id
        ), documents as (
          delete from quote_attachments where quote_id = ${quoteId} returning attachment_id
        )
        select attachment_id as id from drawings union select attachment_id from documents`)) as unknown as Array<{ id: string }>;
      if (files.length > 0) await db.delete(attachments).where(inArray(attachments.id, files.map((file) => file.id)));
      await db.execute(sql`delete from quote_line_items where quote_id = ${quoteId}`);
      await db.execute(sql`delete from quote_parts where quote_id = ${quoteId}`);
      await db.delete(quotes).where(eq(quotes.id, quoteId));
    }
    const organizations = (await db.execute(sql`
      select distinct oc.organization_id as id from organization_contacts oc
      join contacts c on c.id = oc.contact_id
      where lower(c.email) = any(${sql.param(submissions.map((submission) => submission.email.toLowerCase()))}::text[])
    `)) as unknown as Array<{ id: string }>;
    await deleteTestOrganizations(organizations.map((row) => row.id));
    for (const submission of submissions) {
      await awsRfqIntakeStorage.deletePrefix(`intake/${submission.sessionId}/`);
    }
  });

  return {
    track,
    /** Uploads a complete submission, the way the WordPress plugin does. */
    async upload(overrides: Partial<Submission> = {}, contact: Record<string, unknown> = {}): Promise<Submission> {
      const submission = track(newSubmission(overrides));
      await putIntakeObject(submission.cadKey, "ISO-10303-21;", "application/step");
      await putIntakeObject(submission.drawingKey, "%PDF-1.4", "application/pdf");
      await putIntakeObject(`intake/${submission.sessionId}/meta/manifest.json`, manifestFor(submission, contact));
      await putIntakeObject(submission.receiptKey, receiptFor(submission));
      return submission;
    },
  };
}

export async function ledgerFor(submission: Submission) {
  const [row] = await db.select().from(rfqImportLedger).where(eq(rfqImportLedger.receiptKey, submission.receiptKey));
  return row;
}

export const quotesFor = (submission: Submission) =>
  db.select().from(quotes).where(eq(quotes.sourceReceiptNumber, submission.receiptNumber));

export async function failureItemFor(submission: Submission) {
  const [row] = await db.select().from(actionItems).where(eq(actionItems.entityId, submission.receiptKey));
  return row;
}
