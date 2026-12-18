import { z } from "zod";
import {
  baseline,
  identity,
  fingerprint,
  names,
  nameKeys,
  requireCondition,
  site,
  validate,
  type Entry,
} from "./transfer-format.server";

const kind = z.enum(["customer", "vendor"]);
const date = z.string().regex(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?$/);
const original = z.strictObject({
  kind,
  id: z.number().int().positive(),
  created: date,
  updated: date,
  archived: z.boolean(),
  fields: names,
  other_hash: z.string().regex(/^[a-f0-9]{64}$/),
});
const snapshot = z.strictObject({
  version: z.literal(1),
  source: site,
  target: site,
  backupUTC: date,
  capturedUTC: z.string(),
  baseline: z.array(original),
  rows: z.array(
    original.extend({
      result_fingerprint: z.string().nullable(),
      reviewed_by: z.string().nullable(),
      reviewed_at: date.nullable(),
      edits: z.array(
        z.strictObject({ at: date, by: z.string(), fields: names.partial() }),
      ),
    }),
  ),
});
const proposal = z.strictObject({
  version: z.literal(1),
  source: site,
  target: site,
  report: z.object({
    sha256: z.string(),
    captured: z.string(),
    issues: z.array(z.object({ id: z.string() })).default([]),
  }),
  records: z.array(
    z.strictObject({
      kind,
      id: z.number().int().positive(),
      status: z.enum(["edit", "mark only", "hold"]),
      changes: names.partial(),
      reviewedBy: z.string().nullable(),
      reviewedAt: date.nullable(),
      resultFingerprint: z.string().nullable(),
      expected: original.optional(),
    }),
  ),
});
const key = (r: { kind: string; id: number }) => r.kind + ":" + r.id;
export function convertLegacy(raw: unknown, plan: unknown, checksum: string) {
  const snap = snapshot.parse(raw),
    p = proposal.parse(plan);
  requireCondition(
    p.report.sha256 === checksum &&
      p.report.captured === snap.capturedUTC &&
      snap.source === p.source &&
      snap.target === p.target &&
      snap.source !== snap.target,
  );
  const base = new Map(snap.baseline.map((r) => [key(r), r]));
  const records = new Map(p.records.map((r) => [key(r), r]));
  requireCondition(
    base.size === snap.baseline.length &&
      records.size === snap.rows.length &&
      records.size === p.records.length,
  );
  const rows = snap.rows.map((r): Entry => {
    const b = base.get(key(r)),
      proposal = records.get(key(r));
    requireCondition(proposal);
    const expected = proposal.expected;
    const edits = Object.assign({}, ...r.edits.map((e) => e.fields));
    const changed = nameKeys.filter((k) => b?.fields[k] !== r.fields[k]);
    const safe =
      !p.report.issues.some((issue) => issue.id === key(r)) &&
      b &&
      expected &&
      key(expected) === key(b) &&
      !r.archived &&
      !b.archived &&
      !expected.archived &&
      r.created === b.created &&
      r.other_hash === b.other_hash &&
      expected.created === b.created &&
      expected.updated === b.updated &&
      expected.other_hash === b.other_hash &&
      nameKeys.every((k) => expected.fields[k] === b.fields[k]) &&
      b.updated <= snap.backupUTC &&
      r.reviewed_by &&
      r.reviewed_at &&
      r.reviewed_by === proposal.reviewedBy &&
      r.reviewed_at === proposal.reviewedAt &&
      r.result_fingerprint === proposal.resultFingerprint &&
      r.result_fingerprint === fingerprint(r.fields) &&
      // The app stamps the legacy edit and the review in the same transaction.
      // Audit events use PostgreSQL's clock, which can be ahead of the app.
      (!r.edits.length || r.updated <= r.reviewed_at) &&
      r.edits.every((e) => e.by === r.reviewed_by) &&
      proposal.status === (changed.length ? "edit" : "mark only") &&
      Object.keys(proposal.changes).length === changed.length &&
      changed.every(
        (k) => edits[k] === r.fields[k] && proposal.changes[k] === r.fields[k],
      );
    const content = identity(r.created, r.other_hash);
    return {
      key: key(r),
      expected: b ? baseline(content, b.updated, b.fields) : "0".repeat(64),
      content,
      final: r.fields,
      status: safe ? "review" : "hold",
      reason: safe ? null : "source hold",
      result: r.result_fingerprint,
      mark:
        r.reviewed_by && r.reviewed_at
          ? { by: r.reviewed_by, at: r.reviewed_at }
          : null,
    };
  });
  return validate({
    version: 1,
    source: snap.source,
    target: snap.target,
    format: "dpapi-v1",
    exportedAt: snap.capturedUTC,
    rows,
    groups: [],
  });
}
