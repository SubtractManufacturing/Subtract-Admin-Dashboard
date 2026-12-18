import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import { z } from "zod";
import { getEnv } from "../env.server";
import { fields } from "./groups";
import { mapLegacyNames, resultFingerprint } from "./mapping";

export class TransferError extends Error {}
export function requireCondition(
  value: unknown,
  message = "Invalid review file. Export it again.",
): asserts value {
  if (!value) throw new TransferError(message);
}
export const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
export const MAX_BYTES = 4 * 1024 * 1024;
export const site = z.string().regex(/^(?:[a-z0-9]{20}|local-[a-f0-9]{16})$/);
export function destination(url: string) {
  const u = new URL(url);
  if (["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) {
    const id = getEnv("CUTOVER_LOCAL_ID");
    requireCondition(
      id && /^local-[a-f0-9]{16}$/.test(id),
      "Set CUTOVER_LOCAL_ID to a unique local- identifier with 16 lowercase hex digits for this database.",
    );
    return id;
  }
  const direct = /^db\.([a-z0-9]{20})\.supabase\.co$/.exec(u.hostname)?.[1];
  const pooled =
    u.hostname.endsWith(".pooler.supabase.com") &&
    /^[^.]+\.([a-z0-9]{20})$/.exec(decodeURIComponent(u.username))?.[1];
  requireCondition(
    direct || pooled,
    "Cannot identify this database. Use a Supabase project connection or local PostgreSQL.",
  );
  return direct || String(pooled);
}
export function settings() {
  keyBytes();
  return { here: destination(getEnv("DATABASE_URL") ?? "") };
}
export function routing(target: string, here: string) {
  const production = getEnv("CUTOVER_PRODUCTION_TARGET");
  const rehearsal = getEnv("CUTOVER_REHEARSAL_TARGET");
  if (rehearsal === undefined) {
    requireCondition(
      target === here,
      "Wrong destination. The file targets a different database.",
    );
    return "direct";
  }
  // A rehearsal deployment must fail closed even if accidentally connected to
  // the real destination of the file. Never fall back to the direct path.
  requireCondition(
    target === production && here === rehearsal && here !== production,
    "Wrong destination. A rehearsal requires the production file target and a different, explicitly configured clone.",
  );
  return "rehearsal";
}

const text = z
  .string()
  .max(4096)
  .refine((s) => !s.includes("\0"));
export const names = z.strictObject({
  displayName: text,
  companyName: text.nullable(),
  contactName: text.nullable(),
});
export type Names = z.infer<typeof names>;
export const nameKeys = names.keyof().options;
export const fingerprint = (n: Names) => resultFingerprint(mapLegacyNames(n));
export const memberKey = z
  .string()
  .regex(/^(customer|vendor):[1-9]\d{0,9}$/)
  .refine((k) => Number(k.split(":")[1]) <= 2147483647);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const person = z.string().min(1).max(320);
const when = z
  .string()
  .max(50)
  .refine((s) => Number.isFinite(Date.parse(s)));
export const provenance = z.strictObject({ by: person, at: when });
export const rowSchema = z.strictObject({
  key: memberKey,
  expected: hash,
  content: hash,
  final: names,
  status: z.enum(["review", "hold", "unreviewed"]),
  mark: provenance.nullable(),
  // JSON can escape each code unit as six characters and repeat the name.
  result: z.string().max(2 * 4096 * 6 + 64).refine((s) => !s.includes("\0")).nullable(),
  reason: z
    .enum(["source changed", "source hold", "stale approval", "no review"])
    .nullable(),
});
export const planSchema = z.strictObject({
  keys: z.array(memberKey).min(2).max(1000),
  survivor: memberKey,
  sources: z.partialRecord(z.enum(fields), memberKey),
  contacts: z.strictObject({
    into: z.record(memberKey, memberKey),
    fields: z.record(
      memberKey,
      z.partialRecord(z.enum(["person", "title", "email", "phone"]), memberKey),
    ),
  }),
  note: text.refine((s) => s.length <= 2000),
  status: z.enum(["Approved", "Draft", "Needs review"]),
  approval: provenance.nullable(),
});
export const bundleSchema = z.strictObject({
  version: z.literal(1),
  source: site,
  target: site,
  exportedAt: when,
  format: z.enum(["shadow", "dpapi-v1"]),
  rows: z.array(rowSchema).max(10000),
  groups: z.array(planSchema).max(5000),
});
export type Bundle = z.infer<typeof bundleSchema>;
export type Entry = Bundle["rows"][number];
export type Plan = Bundle["groups"][number];
export function validate(raw: unknown) {
  const parsed = bundleSchema.safeParse(raw);
  requireCondition(parsed.success);
  const b = parsed.data;
  const keys = new Set(b.rows.map((r) => r.key));
  requireCondition(keys.size === b.rows.length);
  for (const r of b.rows) {
    if (r.status === "review")
      requireCondition(
        r.mark && !r.reason && r.result === fingerprint(r.final),
      );
  }
  const used = new Set<string>();
  for (const g of b.groups) {
    requireCondition(
      g.keys.includes(g.survivor) && (g.status !== "Approved" || g.approval),
    );
    for (const k of g.keys) {
      requireCondition(
        !used.has(k) && (keys.has(k) || g.status === "Needs review"),
      );
      used.add(k);
    }
  }
  return b;
}
function keyBytes() {
  let key;
  try {
    key = getEnv("CUTOVER_TRANSFER_KEY");
  } catch {
    throw new TransferError(
      "Cannot read CUTOVER_TRANSFER_KEY_FILE. Check its permissions and restart the web app.",
    );
  }
  requireCondition(
    key && /^[a-f0-9]{64}$/i.test(key),
    "Configure CUTOVER_TRANSFER_KEY or CUTOVER_TRANSFER_KEY_FILE with a shared 64-character hex key, then restart the web app.",
  );
  return Buffer.from(key, "hex");
}
const header = Buffer.from("SUBTRACT-REVIEW-1\n");
export function encrypt(bundle: Bundle) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(), iv);
  cipher.setAAD(header);
  const body = Buffer.concat([
    cipher.update(JSON.stringify(validate(bundle)), "utf8"),
    cipher.final(),
  ]);
  const file = Buffer.concat([header, iv, cipher.getAuthTag(), body]);
  requireCondition(
    file.length <= MAX_BYTES,
    "The export exceeds the 4 MiB transfer limit.",
  );
  return file;
}
export function decrypt(file: Buffer) {
  try {
    const h = header.length;
    requireCondition(
      file.length <= MAX_BYTES && file.subarray(0, h).equals(header),
    );
    const cipher = createDecipheriv(
      "aes-256-gcm",
      keyBytes(),
      file.subarray(h, h + 12),
    );
    cipher.setAAD(header);
    cipher.setAuthTag(file.subarray(h + 12, h + 28));
    const plain = Buffer.concat([
      cipher.update(file.subarray(h + 28)),
      cipher.final(),
    ]);
    return validate(JSON.parse(plain.toString("utf8")));
  } catch {
    throw new TransferError(
      "Invalid review file, unsupported version or incorrect transfer key.",
    );
  }
}
export function sign(value: unknown) {
  return createHmac("sha256", keyBytes())
    .update("review-preview-v1\n")
    .update(JSON.stringify(value))
    .digest("hex");
}
// Stable across JSON key ordering and SQL driver representations.
export function identity(created: string, other: string, aliases?: string) {
  return digest(JSON.stringify([created, other, aliases ?? null]));
}
export function baseline(content: string, updated: string, n: Names) {
  return digest(
    JSON.stringify([content, updated, ...nameKeys.map((k) => n[k])]),
  );
}
