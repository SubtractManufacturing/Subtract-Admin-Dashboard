import { db } from "./db";
import { orders, sentEmails, users } from "./db/schema";
import { and, asc, count, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import type { SentEmail } from "./db/schema";
import { EMAIL_CONTEXT, type EmailContextKey } from "./email/email-context-registry";

/** Blocks a new send while one of these exists for (order, context). */
export const ORDER_CONTEXT_BLOCKING_STATUSES = [
  "queued",
  "sending",
  "pending_approval",
  "sent",
  "bounced",
] as const;

/**
 * True if a non-terminal send already exists for this order and context
 * (in flight, delivered, or bounced). Failed / rejected allows retry.
 */
export async function hasBlockingOrderContextSend(
  orderEntityId: string,
  contextKey: EmailContextKey,
): Promise<boolean> {
  const [row] = await db
    .select({ id: sentEmails.id })
    .from(sentEmails)
    .where(
      and(
        eq(sentEmails.entityType, "order"),
        eq(sentEmails.entityId, orderEntityId),
        eq(sentEmails.contextKey, contextKey),
        inArray(sentEmails.status, [...ORDER_CONTEXT_BLOCKING_STATUSES]),
      ),
    )
    .limit(1);
  return row != null;
}

/**
 * No email is still on its way after this long: the longest delay staff can set
 * is a day, and retries add a few hours. Older releases left some rows behind.
 * The worker refuses to send a quote after it, because its prices are unlocked by then.
 */
export const IN_FLIGHT_MS = 48 * 60 * 60_000;

/**
 * Why this quote's prices cannot change while an email offering them has yet to
 * go out; null when none is waiting. The message was written when it was queued.
 */
export async function quoteEmailLockReason(
  quoteId: number,
  executor: Pick<typeof db, "select"> = db,
): Promise<string | null> {
  const oldest = new Date(Date.now() - IN_FLIGHT_MS);
  const waiting = await executor
    .select({ status: sentEmails.status })
    .from(sentEmails)
    .where(
      and(
        eq(sentEmails.entityType, "quote"),
        eq(sentEmails.entityId, String(quoteId)),
        eq(sentEmails.contextKey, EMAIL_CONTEXT.QUOTE_SEND),
        or(
          eq(sentEmails.status, "pending_approval"),
          // Retries refresh updatedAt, so a waiting email's age counts from its queueing.
          and(
            eq(sentEmails.status, "queued"),
            or(gte(sentEmails.createdAt, oldest), gte(sentEmails.approvedAt, oldest)),
          ),
          and(eq(sentEmails.status, "sending"), gte(sentEmails.updatedAt, oldest)),
        ),
      ),
    );
  if (waiting.length === 0) return null;
  return waiting.some((email) => email.status === "pending_approval")
    ? "An email with this quote is waiting for approval, so its line items, prices and validity are locked. Reject that email first."
    : "An email with this quote is about to be sent, so its line items, prices and validity are locked. Wait until it has gone out, then choose Actions > Revise Quote.";
}

type SentEmailListItemBase = Pick<
  SentEmail,
  | "id"
  | "status"
  | "subject"
  | "toAddresses"
  | "ccAddresses"
  | "fromEmail"
  | "fromDisplayName"
  | "htmlBody"
  | "textBody"
  | "errorMessage"
  | "contextKey"
  | "entityType"
  | "entityId"
  | "quoteId"
  | "source"
  | "sentByUserId"
  | "sentByUserEmail"
  | "createdAt"
  | "sentAt"
  | "approvedByUserId"
  | "approvedAt"
  | "rejectedByUserId"
  | "rejectedAt"
>;

/** After order-number enrichment, before audit user labels */
type SentEmailListItemWithOrderNumber = SentEmailListItemBase & {
  orderNumber: string | null;
};

export type SentEmailListItem = SentEmailListItemBase & {
  /** For `entityType === "order"`, batched lookup for `/orders/{orderNumber}` links */
  orderNumber: string | null;
  submittedByLabel: string | null;
  approvedByLabel: string | null;
  rejectedByLabel: string | null;
};

type AuditUserRow = {
  id: string;
  name: string | null;
  email: string;
};

function displayLabelForUser(
  row: AuditUserRow | undefined,
  fallbackId: string,
): string {
  const name = row?.name?.trim();
  if (name) return name;
  return row?.email ?? fallbackId;
}

async function attachAuditUserLabels(
  rows: SentEmailListItemWithOrderNumber[],
): Promise<SentEmailListItem[]> {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.sentByUserId) ids.add(row.sentByUserId);
    if (row.approvedByUserId) ids.add(row.approvedByUserId);
    if (row.rejectedByUserId) ids.add(row.rejectedByUserId);
  }

  if (ids.size === 0) {
    return rows.map((row) => ({
      ...row,
      submittedByLabel: null,
      approvedByLabel: null,
      rejectedByLabel: null,
    }));
  }

  const foundUsers = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(inArray(users.id, [...ids]));

  const userById = new Map(foundUsers.map((u) => [u.id, u]));

  return rows.map((row) => ({
    ...row,
    submittedByLabel: row.sentByUserId
      ? displayLabelForUser(userById.get(row.sentByUserId), row.sentByUserId)
      : null,
    approvedByLabel: row.approvedByUserId
      ? displayLabelForUser(userById.get(row.approvedByUserId), row.approvedByUserId)
      : null,
    rejectedByLabel: row.rejectedByUserId
      ? displayLabelForUser(userById.get(row.rejectedByUserId), row.rejectedByUserId)
      : null,
  }));
}

export interface SentEmailStatusCounts {
  inFlight: number;
  /** queued + sending */
  pendingApproval: number;
  sent: number;
  failed: number;
  bounced: number;
  rejected: number;
  total: number;
}

/** Pending approval, failed delivery, or bounced — used for SERP Email nav badge. */
export function outboundAttentionCountFromStatusCounts(
  counts: SentEmailStatusCounts,
): number {
  return counts.pendingApproval + counts.failed + counts.bounced;
}

const listSelectShape = {
  id: sentEmails.id,
  status: sentEmails.status,
  subject: sentEmails.subject,
  toAddresses: sentEmails.toAddresses,
  ccAddresses: sentEmails.ccAddresses,
  fromEmail: sentEmails.fromEmail,
  fromDisplayName: sentEmails.fromDisplayName,
  htmlBody: sentEmails.htmlBody,
  textBody: sentEmails.textBody,
  errorMessage: sentEmails.errorMessage,
  contextKey: sentEmails.contextKey,
  entityType: sentEmails.entityType,
  entityId: sentEmails.entityId,
  quoteId: sentEmails.quoteId,
  source: sentEmails.source,
  sentByUserId: sentEmails.sentByUserId,
  sentByUserEmail: sentEmails.sentByUserEmail,
  createdAt: sentEmails.createdAt,
  sentAt: sentEmails.sentAt,
  approvedByUserId: sentEmails.approvedByUserId,
  approvedAt: sentEmails.approvedAt,
  rejectedByUserId: sentEmails.rejectedByUserId,
  rejectedAt: sentEmails.rejectedAt,
} as const;

async function attachOrderNumbersToSentEmailRows(
  rows: SentEmailListItemBase[],
): Promise<SentEmailListItemWithOrderNumber[]> {
  const orderIds = new Set<number>();
  for (const r of rows) {
    if (r.entityType !== "order") continue;
    const id = Number.parseInt(r.entityId, 10);
    if (Number.isFinite(id) && id > 0) orderIds.add(id);
  }
  if (orderIds.size === 0) {
    return rows.map((r) => ({ ...r, orderNumber: null }));
  }
  const idList = [...orderIds];
  const found = await db
    .select({ id: orders.id, orderNumber: orders.orderNumber })
    .from(orders)
    .where(inArray(orders.id, idList));
  const map = new Map(found.map((o) => [o.id, o.orderNumber]));

  return rows.map((r) => {
    if (r.entityType !== "order") {
      return { ...r, orderNumber: null };
    }
    const id = Number.parseInt(r.entityId, 10);
    const orderNumber =
      Number.isFinite(id) && id > 0 ? (map.get(id) ?? null) : null;
    return { ...r, orderNumber };
  });
}

export async function countSentEmailsInListWindow(
  minCreatedAt: Date | null,
): Promise<number> {
  const rows = minCreatedAt
    ? await db
        .select({ c: count() })
        .from(sentEmails)
        .where(gte(sentEmails.createdAt, minCreatedAt))
    : await db.select({ c: count() }).from(sentEmails);
  return Number(rows[0]?.c ?? 0);
}

export async function listRecentSentEmails({
  limit = 50,
  offset = 0,
  minCreatedAt = null,
}: {
  limit?: number;
  offset?: number;
  /** When set, only rows with created_at >= this instant are returned. */
  minCreatedAt?: Date | null;
} = {}): Promise<SentEmailListItem[]> {
  const base = db.select(listSelectShape).from(sentEmails);
  const filtered = minCreatedAt
    ? base.where(gte(sentEmails.createdAt, minCreatedAt))
    : base;
  const rows = await filtered
    .orderBy(desc(sentEmails.createdAt))
    .limit(limit)
    .offset(offset);
  const withOrderNumbers = await attachOrderNumbersToSentEmailRows(rows);
  return attachAuditUserLabels(withOrderNumbers);
}

export async function listPendingApprovalEmails(
  minCreatedAt: Date | null = null,
): Promise<SentEmailListItem[]> {
  const statusCond = eq(sentEmails.status, "pending_approval");
  const whereClause = minCreatedAt
    ? and(statusCond, gte(sentEmails.createdAt, minCreatedAt))
    : statusCond;

  const rows = await db
    .select(listSelectShape)
    .from(sentEmails)
    .where(whereClause)
    .orderBy(asc(sentEmails.createdAt));
  const withOrderNumbers = await attachOrderNumbersToSentEmailRows(rows);
  return attachAuditUserLabels(withOrderNumbers);
}

export async function getSentEmailStatusCounts(
  minCreatedAt: Date | null = null,
): Promise<SentEmailStatusCounts> {
  const base = db
    .select({
      status: sentEmails.status,
      count: sql<number>`cast(count(*) as int)`,
    })
    .from(sentEmails);
  const filtered = minCreatedAt
    ? base.where(gte(sentEmails.createdAt, minCreatedAt))
    : base;
  const rows = await filtered.groupBy(sentEmails.status);

  const map = Object.fromEntries(rows.map((r) => [r.status, r.count]));

  const inFlight = (map["queued"] ?? 0) + (map["sending"] ?? 0);
  const pendingApproval = map["pending_approval"] ?? 0;
  const sent = map["sent"] ?? 0;
  const failed = map["failed"] ?? 0;
  const bounced = map["bounced"] ?? 0;
  const rejected = map["rejected"] ?? 0;

  return {
    inFlight,
    pendingApproval,
    sent,
    failed,
    bounced,
    rejected,
    total: inFlight + pendingApproval + sent + failed + bounced + rejected,
  };
}
