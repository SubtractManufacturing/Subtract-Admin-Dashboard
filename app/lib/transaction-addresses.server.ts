import { randomUUID } from "node:crypto";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { db } from "./db";
import {
  accounts,
  addresses,
  orders,
  organizations,
  quotes,
} from "./db/schema";
import type { Executor } from "./organizations/accounts.server";
import { isUnlocked } from "./organizations/gate.server";
import type { Tx } from "./organizations/snapshot.server";
import type { AddressFields } from "./organizations/types";
import { unlockedWrite, writeStage } from "./organizations/write-stage.server";
import { quoteSectionLocks } from "./quote-detail/view";
import type {
  AddressRole,
  AddressReview,
  TransactionAddresses,
} from "./transaction-addresses";

type Kind = "quote" | "order";
type Location = AddressFields | null;
export class TransactionAddressError extends Error {}
function fail(message: string): never {
  throw new TransactionAddressError(message);
}

const roles = ["billing", "shipping"] as const;
const fields = [
  "line1",
  "line2",
  "city",
  "state",
  "postalCode",
  "country",
] as const;
function clean(value?: Location): Location {
  if (!value) return null;
  const result = {} as AddressFields;
  for (const key of fields) {
    const field = value[key];
    if (field != null && typeof field !== "string") fail("Invalid address");
    result[key] = field?.trim() || null;
  }
  return fields.some((k) => k !== "country" && result[k]) ? result : null;
}
function same(a: Location, b: Location) {
  const norm = (v?: string | null) =>
    v?.trim().replace(/\s+/g, " ").toLowerCase() || "";
  return fields.every((k) => norm(a?.[k]) === norm(b?.[k]));
}
function run<T>(executor: Executor, fn: (tx: Tx) => Promise<T>) {
  return executor === db ? db.transaction(fn) : fn(executor as Tx);
}

async function documentRow(tx: Tx, kind: Kind, id: number, lock = true) {
  const table = kind === "quote" ? quotes : orders;
  const query = tx.select().from(table).where(eq(table.id, id));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) fail("Record no longer exists");
  return row;
}

type Row = Awaited<ReturnType<typeof documentRow>>;
function editable(kind: Kind, row: Row) {
  if (
    kind === "quote"
      ? quoteSectionLocks(row.status).details
      : ["Shipped", "Delivered", "Completed", "Cancelled", "Archived"].includes(
          row.status,
        )
  )
    fail("This record is locked");
}

async function bookFor(tx: Tx, accountId: string, lock = true) {
  const query = tx
    .select({ orgId: organizations.id, billingId: accounts.billingAddressId })
    .from(accounts)
    .innerJoin(organizations, eq(accounts.organizationId, organizations.id))
    .where(and(eq(accounts.id, accountId), eq(accounts.type, "customer")));
  const [account] = await (lock ? query.for("update") : query);
  if (!account) fail("Customer unavailable");
  const list = tx
    .select()
    .from(addresses)
    .where(
      and(
        eq(addresses.organizationId, account.orgId),
        eq(addresses.isArchived, false),
      ),
    )
    .orderBy(desc(addresses.isDefaultShipping), addresses.label, addresses.id);
  const rows = await (lock ? list.for("update") : list);
  return {
    accountId,
    orgId: account.orgId,
    rows,
    billing: clean(rows.find((a) => a.id === account.billingId)),
    shipping: clean(rows.find((a) => a.isDefaultShipping)),
  };
}

type Book = Awaited<ReturnType<typeof bookFor>>;
function values(row: Row, book: Book) {
  return row.addressSnapshotAt
    ? { billing: row.billingSnapshot, shipping: row.shippingSnapshot }
    : { billing: book.billing, shipping: book.shipping };
}

function reviewHistory(tx: Tx, book: Book) {
  return tx
    .select({
      reviews: orders.addressReviews,
      acknowledged: orders.acknowledgedReviews,
      created: orders.createdAt,
    })
    .from(orders)
    .where(
      and(
        eq(orders.customerAccountId, book.accountId),
        isNotNull(orders.addressReviews),
      ),
    )
    .orderBy(desc(orders.checkoutImportedAt), desc(orders.id));
}
async function reviewsFor(tx: Tx, row: Row, book: Book) {
  const recent = await reviewHistory(tx, book);
  const seen = new Set<AddressRole>();
  const result: AddressReview[] = [];
  for (const { reviews, acknowledged, created } of recent) {
    for (const review of reviews ?? []) {
      const own = "orderNumber" in row && review.orderId === row.id;
      if (
        (!own && created > row.createdAt) ||
        acknowledged?.includes(review.id) ||
        !same(review.currentDefault, book[review.role]) ||
        (!own && seen.has(review.role))
      )
        continue;
      seen.add(review.role);
      if (
        !own &&
        (row.acknowledgedReviews?.includes(review.id) ||
          same(values(row, book)[review.role], review.address))
      )
        continue;
      result.push(review);
    }
  }
  return result;
}

export async function loadTransactionAddresses(
  kind: Kind,
  id: number,
): Promise<TransactionAddresses | null> {
  if (!(await isUnlocked())) return null;
  return db.transaction(async (tx) => {
    const row = await documentRow(tx, kind, id, false);
    if (!row.customerAccountId) return null;
    const book = await bookFor(tx, row.customerAccountId, false);
    return {
      accountId: book.accountId,
      ...values(row, book),
      addresses: book.rows.map(
        ({
          id,
          label,
          isDefaultShipping,
          organizationId,
          lastUsedAt,
          ...a
        }) => ({
          id,
          label,
          isDefaultShipping,
          organizationId,
          lastUsedAt: lastUsedAt?.toISOString() ?? null,
          line1: a.line1,
          line2: a.line2,
          city: a.city,
          state: a.state,
          postalCode: a.postalCode,
          country: a.country,
        }),
      ),
      reviews: await reviewsFor(tx, row, book),
    };
  });
}

async function touch(tx: Tx, id: string) {
  await tx
    .update(addresses)
    .set({ lastUsedAt: new Date() })
    .where(eq(addresses.id, id));
}

export async function initializeTransactionAddresses(
  kind: Kind,
  id: number,
  executor: Executor = db,
  sourceQuoteId?: number,
) {
  return run(executor, async (tx) => {
    if ((await writeStage(tx)) !== "unlocked") return;
    const row = await documentRow(tx, kind, id);
    const source = sourceQuoteId
      ? await documentRow(tx, "quote", sourceQuoteId, false)
      : null;
    const book = row.customerAccountId
      ? await bookFor(tx, row.customerAccountId)
      : null;
    const selected =
      book && source && source.customerAccountId === book.accountId
        ? values(source, book)
        : book;
    const patch = {
      addressSnapshotAt: new Date(),
      billingSnapshot: selected?.billing ?? null,
      shippingSnapshot: selected?.shipping ?? null,
      acknowledgedReviews:
        source && source.customerAccountId === row.customerAccountId
          ? source.acknowledgedReviews
          : null,
    };
    if (kind === "quote")
      await tx.update(quotes).set(patch).where(eq(quotes.id, id));
    else
      await tx
        .update(orders)
        .set({ ...patch, addressReviews: null, checkoutImportedAt: null })
        .where(eq(orders.id, id));
    if (book && selected)
      for (const a of book.rows) {
        if (roles.some((role) => selected[role] && same(a, selected[role])))
          await touch(tx, a.id);
      }
  });
}

// Freeze the last known customer defaults once, before Unlock merges any organizations.
export async function backfillTransactionAddresses(tx: Tx) {
  const json = (alias: "b" | "s") => {
    const a = sql.identifier(alias);
    return sql`CASE WHEN ${a}.id IS NOT NULL THEN jsonb_build_object(
      'line1', ${a}.line1, 'line2', ${a}.line2, 'city', ${a}.city, 'state', ${a}.state,
      'postalCode', ${a}.postal_code, 'country', ${a}.country) END`;
  };
  for (const table of [quotes, orders]) {
    await tx.execute(sql`UPDATE ${table} d SET billing_snapshot = ${json("b")},
      shipping_snapshot = ${json("s")}, address_snapshot_at = now()
      FROM accounts a
      LEFT JOIN addresses b ON b.id = a.billing_address_id AND NOT b.is_archived
      LEFT JOIN addresses s ON s.organization_id = a.organization_id AND s.is_default_shipping AND NOT s.is_archived
      WHERE d.customer_account_id = a.id AND d.address_snapshot_at IS NULL`);
  }
}

async function setDefault(tx: Tx, book: Book, role: AddressRole, id: string) {
  const updatedAt = new Date();
  if (role === "billing") {
    await tx
      .update(accounts)
      .set({ billingAddressId: id, updatedAt })
      .where(eq(accounts.id, book.accountId));
  } else {
    await tx
      .update(addresses)
      .set({ isDefaultShipping: false, updatedAt })
      .where(
        and(
          eq(addresses.organizationId, book.orgId),
          eq(addresses.isDefaultShipping, true),
        ),
      );
    await tx
      .update(addresses)
      .set({ isDefaultShipping: true, updatedAt })
      .where(eq(addresses.id, id));
  }
}

async function reuseOrSave(tx: Tx, book: Book, address: AddressFields) {
  const match = book.rows.find((a) => same(a, address));
  if (match) {
    await touch(tx, match.id);
    return match.id;
  }
  const [created] = await tx
    .insert(addresses)
    .values({ ...address, organizationId: book.orgId, lastUsedAt: new Date() })
    .returning();
  book.rows.push(created);
  return created.id;
}

export async function importOrderAddresses(
  orderId: number,
  input: Partial<Record<AddressRole, Location>>,
  expectedCustomerId: string,
  sourceQuoteId: number,
  executor: Executor = db,
  manual = false,
) {
  return run(executor, async (tx) => {
    if ((await writeStage(tx)) !== "unlocked") return false;
    const row = await documentRow(tx, "order", orderId);
    if (
      !("orderNumber" in row) ||
      row.customerAccountId !== expectedCustomerId ||
      (row.sourceQuoteId ?? row.quoteId) !== sourceQuoteId
    )
      fail("Order customer or quote changed");
    if (!manual && row.checkoutImportedAt) return false;
    editable("order", row);
    const book = await bookFor(tx, expectedCustomerId);
    const snapshot = values(row, book);
    let reviews = row.addressReviews ?? [];
    const history = await reviewHistory(tx, book);
    let changed = false;
    for (const role of roles) {
      const incoming = clean(input[role]);
      if (
        !incoming?.line1?.trim() ||
        (row.checkoutImportedAt && same(snapshot[role], incoming))
      )
        continue;
      const addressId = await reuseOrSave(tx, book, incoming);
      reviews = reviews.filter((r) => r.role !== role);
      if (!book[role]) await setDefault(tx, book, role, addressId);
      else if (
        !same(book[role], incoming) &&
        !history.some((h) =>
          h.reviews?.some(
            (r) =>
              h.acknowledged?.includes(r.id) &&
              r.role === role &&
              same(r.address, incoming) &&
              same(r.currentDefault, book[role]),
          ),
        )
      ) {
        reviews.push({
          id: randomUUID(),
          role,
          orderId,
          address: incoming,
          currentDefault: book[role],
        });
      }
      snapshot[role] = incoming;
      changed = true;
    }
    if (!changed) return false;
    await tx
      .update(orders)
      .set({
        billingSnapshot: snapshot.billing,
        shippingSnapshot: snapshot.shipping,
        addressReviews: reviews.length ? reviews : null,
        checkoutImportedAt: new Date(),
        addressSnapshotAt: new Date(),
      })
      .where(eq(orders.id, orderId));
    return true;
  });
}

async function save(
  tx: Tx,
  kind: Kind,
  row: Row,
  book: Book,
  role: AddressRole,
  address: Location,
  acknowledged: string[],
) {
  editable(kind, row);
  const snapshot = values(row, book);
  snapshot[role] = address;
  const patch = {
    billingSnapshot: snapshot.billing,
    shippingSnapshot: snapshot.shipping,
    addressSnapshotAt: new Date(),
    acknowledgedReviews: [...(row.acknowledgedReviews ?? []), ...acknowledged],
  };
  if ("orderNumber" in row) {
    const remaining = row.addressReviews?.filter((r) => r.role !== role);
    await tx
      .update(orders)
      .set({ ...patch, addressReviews: remaining?.length ? remaining : null })
      .where(eq(orders.id, row.id));
  } else await tx.update(quotes).set(patch).where(eq(quotes.id, row.id));
}

export async function saveTransactionAddress(
  kind: Kind,
  id: number,
  role: AddressRole,
  choice: AddressFields | string,
  expectedAccountId: string,
) {
  return db.transaction(async (tx) => {
    await unlockedWrite(tx);
    const row = await documentRow(tx, kind, id);
    if (!row.customerAccountId || expectedAccountId !== row.customerAccountId)
      fail("Customer changed. Reload the page.");
    const book = await bookFor(tx, row.customerAccountId);
    const match =
      typeof choice === "string"
        ? book.rows.find((a) => a.id === choice)
        : null;
    const address = clean(typeof choice === "string" ? match : choice);
    if (!roles.includes(role) || !address)
      fail("Choose a saved address or enter a new address");
    if (match) await touch(tx, match.id);
    const reviews = await reviewsFor(tx, row, book);
    await save(
      tx,
      kind,
      row,
      book,
      role,
      address,
      reviews.filter((r) => r.role === role).map((r) => r.id),
    );
  });
}

export async function resolveAddressReview(
  kind: Kind,
  id: number,
  reviewId: string,
  decision: "makeDefault" | "once" | "useLast" | "useDefault",
  expectedAccountId: string,
) {
  return db.transaction(async (tx) => {
    await unlockedWrite(tx);
    const row = await documentRow(tx, kind, id);
    if (!row.customerAccountId || expectedAccountId !== row.customerAccountId)
      fail("Customer changed. Reload the page.");
    const book = await bookFor(tx, row.customerAccountId);
    const review = (await reviewsFor(tx, row, book)).find(
      (r) => r.id === reviewId,
    );
    if (!review) fail("This address review has changed. Reload the page.");
    const { role, address } = review;
    if ("orderNumber" in row && review.orderId === row.id) {
      if (decision === "makeDefault") {
        const addressId = await reuseOrSave(tx, book, address);
        await setDefault(tx, book, role, addressId);
      } else if (decision !== "once")
        fail("Choose whether to change the default");
      const remaining = row.addressReviews?.filter((r) => r.id !== reviewId);
      await tx
        .update(orders)
        .set(
          decision === "once"
            ? {
                acknowledgedReviews: [
                  ...(row.acknowledgedReviews ?? []),
                  reviewId,
                ],
              }
            : { addressReviews: remaining?.length ? remaining : null },
        )
        .where(eq(orders.id, id));
      return;
    }
    if (decision !== "useLast" && decision !== "useDefault")
      fail("Choose an address for this record");
    const selected = decision === "useLast" ? address : book[role];
    const match = book.rows.find((a) => same(a, selected));
    if (match) await touch(tx, match.id);
    await save(tx, kind, row, book, role, selected, [reviewId]);
  });
}
