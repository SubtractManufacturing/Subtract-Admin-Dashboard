/** Plays the public website: uploads an RFQ package and calls the signed webhook. */
import { createHmac, randomUUID } from "node:crypto";
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

import manifest from "../../app/lib/rfq-intake/fixtures/wordpress-manifest-v3.json" with { type: "json" };
import { pdf } from "./files";
import { BASE_URL, RFQ_WEBHOOK_SECRET, appEnv } from "./env";

const settings = appEnv();
const s3 = () =>
  new S3Client({
    endpoint: settings.INTAKE_S3_ENDPOINT,
    region: settings.INTAKE_S3_REGION,
    forcePathStyle: true,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });

export type RfqPackage = { receiptKey: string; receiptNumber: string; fileName: string };

export async function putRfqPackage(contact: {
  firstName: string;
  lastName: string;
  company: string;
  email: string;
}): Promise<RfqPackage> {
  const client = s3();
  const sessionId = randomUUID();
  const prefix = `intake/${sessionId}`;
  const receiptNumber = `RFQ-E2E-${randomUUID().slice(0, 8)}`;
  const partKey = `${prefix}/parts/${randomUUID()}_bracket.step`;
  const drawingKey = `${prefix}/drawings/${randomUUID()}_bracket.pdf`;
  const put = (Key: string, Body: string | Buffer, ContentType: string) =>
    client.send(new PutObjectCommand({ Bucket: settings.INTAKE_S3_BUCKET, Key, Body, ContentType }));

  await put(partKey, "ISO-10303-21;", "application/step");
  await put(drawingKey, pdf("Bracket"), "application/pdf");
  await put(
    `${prefix}/meta/manifest.json`,
    JSON.stringify({
      ...manifest,
      session_id: sessionId,
      contact: {
        ...manifest.contact,
        first_name: contact.firstName,
        last_name: contact.lastName,
        company: contact.company,
        email: contact.email,
      },
      parts: [{ ...manifest.parts[0], part_id: randomUUID(), part_file_key: partKey, drawing_file_keys: [drawingKey] }],
    }),
    "application/json",
  );
  // The receipt is written last: it is what marks a package complete.
  const receiptKey = `${prefix}/meta/receipt.json`;
  await put(
    receiptKey,
    JSON.stringify({
      receipt_number: receiptNumber,
      session_id: sessionId,
      submitted_at: "2026-09-30T01:04:05+00:00",
      manifest_key: `${prefix}/meta/manifest.json`,
    }),
    "application/json",
  );
  client.destroy();
  return { receiptKey, receiptNumber, fileName: "bracket.step" };
}

export function callRfqWebhook(receiptKey: string, secret = RFQ_WEBHOOK_SECRET): Promise<Response> {
  const body = JSON.stringify({ receipt_key: receiptKey });
  return fetch(`${BASE_URL}/api/rfq-intake/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-rfq-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body,
  });
}

/** Packages left by an earlier run would be imported by the worker's scheduled scan. */
export async function emptyBuckets() {
  const client = s3();
  for (const Bucket of [settings.S3_BUCKET, settings.INTAKE_S3_BUCKET]) {
    for (;;) {
      const { Contents = [] } = await client.send(new ListObjectsV2Command({ Bucket }));
      if (Contents.length === 0) break;
      await client.send(
        new DeleteObjectsCommand({ Bucket, Delete: { Objects: Contents.map(({ Key }) => ({ Key: Key! })) } }),
      );
    }
  }
  client.destroy();
}
