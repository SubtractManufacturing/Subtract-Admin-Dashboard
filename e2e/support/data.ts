/** Rows a spec needs but is not about. Creating them in the browser is its own spec. */
import { randomUUID } from "node:crypto";
import type { Sql } from "postgres";

export type SeededAccount = { accountId: string; organizationId: string; name: string; email: string };

async function seedAccount(
  sql: Sql,
  type: "customer" | "vendor",
  input: { name: string; email?: string; contactName?: string },
): Promise<SeededAccount> {
  const email = input.email ?? `buyer-${randomUUID()}@customer.example`;
  const [organization] = await sql`
    insert into organizations ${sql({ kind: "business", name: input.name })} returning id`;
  const [contact] = await sql`
    insert into contacts ${sql({ name: input.contactName ?? "Casey Contact", email })} returning id`;
  await sql`insert into organization_contacts ${sql({
    organization_id: organization.id,
    contact_id: contact.id,
    is_primary: true,
  })}`;
  const [account] = await sql`
    insert into accounts ${sql({ organization_id: organization.id, type })} returning id`;
  return { accountId: account.id, organizationId: organization.id, name: input.name, email };
}

export const seedCustomer = (sql: Sql, input: { name: string; email?: string; contactName?: string }) =>
  seedAccount(sql, "customer", input);
export const seedVendor = (sql: Sql, input: { name: string; email?: string; contactName?: string }) =>
  seedAccount(sql, "vendor", input);

type Line = { name: string; quantity: number; unitPrice: string };

const cents = (value: string) => Math.round(Number(value) * 100);
const totalOf = (lines: Line[]) =>
  (lines.reduce((sum, line) => sum + line.quantity * cents(line.unitPrice), 0) / 100).toFixed(2);

export async function seedQuote(
  sql: Sql,
  input: { customer: SeededAccount; status?: string; lines?: Line[] },
): Promise<{ id: number; number: string; total: string }> {
  const lines = input.lines ?? [{ name: "Bracket", quantity: 2, unitPrice: "50.00" }];
  const total = totalOf(lines);
  const number = `QE2E-${randomUUID().slice(0, 8)}`;
  const [quote] = await sql`
    insert into quotes ${sql({
      quote_number: number,
      customer_account_id: input.customer.accountId,
      status: input.status ?? "Draft",
      subtotal: total,
      total,
      expiration_days: 14,
    })} returning id`;
  for (const [index, line] of lines.entries()) {
    await sql`insert into quote_line_items ${sql({
      quote_id: quote.id,
      name: line.name,
      quantity: line.quantity,
      unit_price: line.unitPrice,
      total_price: totalOf([line]),
      sort_order: index,
    })}`;
  }
  return { id: quote.id, number, total };
}

export async function seedOrder(
  sql: Sql,
  input: { customer: SeededAccount; vendor?: SeededAccount; status?: string; lines?: Line[] },
): Promise<{ id: number; number: string; total: string }> {
  const lines = input.lines ?? [{ name: "Bracket", quantity: 2, unitPrice: "50.00" }];
  const total = totalOf(lines);
  const number = `OE2E-${randomUUID().slice(0, 8)}`;
  const [order] = await sql`
    insert into orders ${sql({
      order_number: number,
      customer_account_id: input.customer.accountId,
      vendor_account_id: input.vendor?.accountId ?? null,
      status: input.status ?? "Pending",
      total_price: total,
      vendor_pay: (cents(total) * 0.7 / 100).toFixed(2),
    })} returning id`;
  for (const line of lines) {
    await sql`insert into order_line_items ${sql({
      order_id: order.id,
      name: line.name,
      quantity: line.quantity,
      unit_price: line.unitPrice,
    })}`;
  }
  return { id: order.id, number, total };
}

/**
 * One person may send 10 emails in 5 minutes, and one record 1 a minute. Every
 * spec sends as the same few people, so move finished emails into the past.
 */
export const letEmailLimitsPass = (sql: Sql) =>
  sql`update sent_emails set created_at = created_at - interval '10 minutes'
      where status in ('sent', 'failed') and created_at > now() at time zone 'utc' - interval '10 minutes'`;

/**
 * Holds a database lock while `run` changes a shared setting, so parallel
 * workers (and `--repeat-each`) take turns.
 */
export async function withLock<T>(sql: Sql, name: string, run: () => Promise<T>): Promise<T> {
  const connection = await sql.reserve();
  try {
    await connection`select pg_advisory_lock(hashtext(${name}))`;
    return await run();
  } finally {
    await connection`select pg_advisory_unlock(hashtext(${name}))`;
    connection.release();
  }
}
