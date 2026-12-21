/**
 * The review list (ADR-0014 "Review before Switch > Names and types").
 *
 * One row per active old Customer or Vendor. A reviewer corrects the company,
 * contact and display name, or marks the row as right.
 *
 * A save corrects the OLD row, through today's `updateCustomer` /
 * `updateVendor`, so it writes the same Event log the Customer form writes.
 * That is the only way the cutover tooling changes an old row. The new tables
 * follow on the next Sync; a save does not run Sync.
 *
 * Lock the source before comparing the names. The edit, audit event and
 * review mark commit together while the stage and gate remain stable.
 */
import { and, eq, sql } from "drizzle-orm";

import { parties, partyHash } from "./transfer-rows.server";
import { updateCustomer } from "./legacy-customers.server";
import { db } from "../db";
import { customers, cutoverState, cutoverReviewMarks, eventLogs, users, vendors } from "../db/schema";
import { updateVendor } from "./legacy-vendors.server";
import {
  blankToNull,
  mapLegacyNames,
  resultFingerprint,
  reviewFlags,
  type LegacyType,
} from "./mapping";


export type ReviewRow = {
  type: LegacyType;
  id: number;
  displayName: string;
  companyName: string | null;
  contactName: string | null;
  email: string | null;
  /** True while a mark exists for exactly the result this row maps to now. */
  reviewed: boolean;
  revision: string | null;
  reviewedAt: Date | null;
  reviewedBy: string | null;
};

export type ReviewProgress = {
  total: number;
  reviewed: number;
  flagged: number;
  flaggedUnreviewed: number;
};

type NameColumns = {
  displayName: string;
  companyName: string | null;
  contactName: string | null;
};

const fingerprintOf = (row: NameColumns) => resultFingerprint(mapLegacyNames(row));

/**
 * Every active Customer and Vendor (the same rows as
 * scripts/sql/organizations-precheck.sql), Customers first, by display name.
 * The order does not depend on flags or marks, so a row stays where it is
 * while the reviewer works through the list.
 */
export async function loadReviewRows(reader: Tx | typeof db = db): Promise<ReviewRow[]> {
  const [customerRows, vendorRows, marks] = await Promise.all([
    reader
      .select({
        id: customers.id,
        displayName: customers.displayName,
        companyName: customers.companyName,
        contactName: customers.contactName,
        email: customers.email,
      })
      .from(customers)
      .where(eq(customers.isArchived, false)),
    reader
      .select({
        id: vendors.id,
        displayName: vendors.displayName,
        companyName: vendors.companyName,
        contactName: vendors.contactName,
        email: vendors.email,
      })
      .from(vendors)
      .where(eq(vendors.isArchived, false)),
    reader
      .select({
        legacyType: cutoverReviewMarks.legacyType,
        legacyId: cutoverReviewMarks.legacyId,
        resultFingerprint: cutoverReviewMarks.resultFingerprint,
        revision: sql<string>`${cutoverReviewMarks}.xmin::text`,
        reviewedAt: cutoverReviewMarks.reviewedAt,
        reviewerName: users.name,
        reviewerEmail: users.email,
      })
      .from(cutoverReviewMarks)
      .leftJoin(users, eq(users.id, cutoverReviewMarks.reviewedBy)),
  ]);
  const markByKey = new Map(marks.map((mark) => [`${mark.legacyType}:${mark.legacyId}`, mark]));

  const rows: ReviewRow[] = [];
  for (const [type, list] of [
    ["customer", customerRows],
    ["vendor", vendorRows],
  ] as const) {
    const sorted = [...list].sort(
      (a, b) =>
        a.displayName.localeCompare(b.displayName, "en", { sensitivity: "base" }) ||
        a.id - b.id,
    );
    for (const row of sorted) {
      const mark = markByKey.get(`${type}:${row.id}`);
      // A mark for another result is stale: the row changed since the review.
      const reviewed = mark?.resultFingerprint === fingerprintOf(row);
      rows.push({
        type,
        ...row,
        reviewed,
        revision: reviewed ? mark!.revision : null,
        reviewedAt: reviewed ? mark!.reviewedAt : null,
        reviewedBy: reviewed ? (mark!.reviewerName ?? mark!.reviewerEmail ?? null) : null,
      });
    }
  }
  return rows;
}

export function reviewProgress(rows: ReviewRow[]): ReviewProgress {
  const flagged = rows.filter((row) => reviewFlags(row).length > 0);
  return {
    total: rows.length,
    reviewed: rows.filter((row) => row.reviewed).length,
    flagged: flagged.length,
    flaggedUnreviewed: flagged.filter((row) => !row.reviewed).length,
  };
}

export class ReviewError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "ReviewError";
  }
}

export type ReviewActor = { userId: string; email?: string | null };

export type ReviewSave = {
  type: LegacyType;
  id: number;
  /** The three fields as the reviewer saw them; a save against anything else is refused. */
  seen: NameColumns;
  /** Only the fields the reviewer edited. An empty object marks the row as right. */
  changes: Partial<NameColumns>;
};

export type ReviewSaveResult = {
  /** The old columns that were written. Empty when the row was only marked. */
  changedFields: Array<keyof NameColumns>;
  row: NameColumns;
};

const sameStored = (a: string | null, b: string | null) => (a ?? null) === (b ?? null);

/** Preview and save must agree on the exact names that would be stored. */
export function reviewChanges(current: NameColumns, requested: Partial<NameColumns>) {
  const changes: Partial<NameColumns> = {};
  if (requested.displayName !== undefined) {
    const displayName = requested.displayName.trim();
    if (!displayName) return null;
    if (displayName !== current.displayName) changes.displayName = displayName;
  }
  for (const field of ["companyName", "contactName"] as const) {
    if (requested[field] === undefined) continue;
    const value = blankToNull(requested[field]);
    if (value === null && blankToNull(current[field]) === null) continue;
    if (value !== current[field]) changes[field] = value;
  }
  return changes;
}

/**
 * Save a review: write the edited fields to the old row (if any), then mark
 * the row as reviewed for the result it now maps to.
 */
export async function saveReview(
  input: ReviewSave,
  actor: ReviewActor,
): Promise<ReviewSaveResult> {
  return db.transaction(async (tx) => {
    await guardReview(tx);
    return saveLocked(tx, input, actor);
  });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function guardReview(tx: Tx) {
  const [state] = await tx.select().from(cutoverState).where(eq(cutoverState.id, 1)).for("share");
  if (state?.stage !== "shadow" || state.maintenanceGate) {
    throw new ReviewError(409, "Reviews require Shadow with maintenance off. Nothing was saved.");
  }
}

export async function saveLocked(tx: Tx, input: ReviewSave, actor: ReviewActor): Promise<ReviewSaveResult> {
  const table = input.type === "customer" ? customers : vendors;
  const [current] = await tx
    .select({
      displayName: table.displayName,
      companyName: table.companyName,
      contactName: table.contactName,
      isArchived: table.isArchived,
    })
    .from(table)
    .where(eq(table.id, input.id))
    .for("update");
  if (!current || current.isArchived) {
    throw new ReviewError(404, "That record is archived or no longer exists. Reload the list.");
  }
  if (
    current.displayName !== input.seen.displayName ||
    !sameStored(current.companyName, input.seen.companyName) ||
    !sameStored(current.contactName, input.seen.contactName)
  ) {
    throw new ReviewError(
      409,
      "Someone changed this record since the list was loaded. Nothing was saved; the row now shows the current values.",
    );
  }

  const changes = reviewChanges(current, input.changes);
  if (!changes) throw new ReviewError(400, "The display name cannot be empty.");

  const changedFields = Object.keys(changes) as Array<keyof NameColumns>;
  if (changedFields.length > 0) {
    const [before] = await parties(tx, input.type, input.id);
    const eventContext = { userId: actor.userId, userEmail: actor.email ?? undefined };
    if (input.type === "customer") await updateCustomer(input.id, changes, eventContext, tx);
    else await updateVendor(input.id, changes, eventContext, tx);
    const [after] = await parties(tx, input.type, input.id);
    // Only hashes go in the cutover event. A result mark alone cannot prove an edit.
    await tx.insert(eventLogs).values({
      // now() dates the transaction, which may have started before the
      // preceding writer. Stamp this statement while holding the row lock.
      createdAt: sql`statement_timestamp()`,
      entityType: "system", entityId: "cutover", eventType: "cutover_review_edit",
      eventCategory: "system", title: "Review names corrected", ...eventContext,
      metadata: { key: input.type + ":" + input.id, before: partyHash(before), after: partyHash(after) },
    });
  }

  const row: NameColumns = { ...current, ...changes };
  const fingerprint = fingerprintOf(row);
  const reviewedAt = new Date();
  await tx
    .insert(cutoverReviewMarks)
    .values({
      legacyType: input.type,
      legacyId: input.id,
      resultFingerprint: fingerprint,
      reviewedBy: actor.userId,
      reviewedAt,
    })
    .onConflictDoUpdate({
      target: [cutoverReviewMarks.legacyType, cutoverReviewMarks.legacyId],
      set: { resultFingerprint: fingerprint, reviewedBy: actor.userId, reviewedAt },
    });
  return {
    changedFields,
    row: {
      displayName: row.displayName,
      companyName: row.companyName,
      contactName: row.contactName,
    },
  };
}

/** Take a reviewed mark back. Changes no old row. */
export async function clearReview(type: LegacyType, id: number, revision: string | null): Promise<void> {
  await db.transaction(async (tx) => {
    await guardReview(tx);
    // PostgreSQL replaces xmin on every upsert, even for identical names and timestamps.
    const removed = await tx.delete(cutoverReviewMarks)
      .where(and(
        eq(cutoverReviewMarks.legacyType, type),
        eq(cutoverReviewMarks.legacyId, id),
        sql`xmin::text = ${revision ?? ""}`,
      ))
      .returning({ id: cutoverReviewMarks.legacyId });
    if (!removed.length) throw new ReviewError(409, "This review changed. Reload before undoing it.");
  });
}
