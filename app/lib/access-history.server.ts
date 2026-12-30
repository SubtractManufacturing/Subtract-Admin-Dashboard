import { and, asc, desc, eq, gt, lt, sql } from "drizzle-orm";
import { db } from "./db";
import {
  accounts,
  loginAuditLogs as logins,
  organizations,
  portalAccessLogs as files,
  users,
} from "./db/schema";
import { isUuid } from "./organizations/types";
import { memberEmail } from "./portal/member-email.server";

const PAGE_SIZE = 25;

function page<T extends { id: string | number }>(
  result: T[],
  cursor: string | null,
  newer: boolean,
) {
  const rows = result.slice(0, PAGE_SIZE);
  if (newer) rows.reverse();
  const more = result.length > PAGE_SIZE;
  return {
    rows,
    newer: (newer ? more : cursor) ? rows[0]?.id : undefined,
    older: (newer ? cursor : more) ? rows.at(-1)?.id : undefined,
  };
}

// The login form records unvalidated input even when authentication fails.
function displayEmail(value: string) {
  return /^[^\s@/?\\]+@[^\s@/?\\]+$/.test(value) && value.length <= 320
    ? value
    : "Invalid email";
}

// Only display labels from the manifest. Never serialize arbitrary JSON,
// storage locators, or signed URLs into the Remix response.
function label(value: unknown) {
  return typeof value === "string" &&
    value &&
    !/[\\/:?#\r\n]|%2f|%5c|%3f/i.test(value)
    ? value
    : null;
}

function manifest(details: unknown) {
  if (!Array.isArray(details)) return [];
  return details.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const name = label(item.name) || label(item.id);
    if (!name) return [];
    return [
      {
        name,
        revision: label(item.revision),
        version: Number.isSafeInteger(item.version)
          ? Number(item.version)
          : null,
      },
    ];
  });
}

export async function loadAccessHistory(params: URLSearchParams) {
  const signIns = params.get("view") === "sign-ins";
  const value = params.get("newer") ?? params.get("older");
  const valid = signIns
    ? /^[1-9]\d{0,9}$/.test(value ?? "") && Number(value) <= 2147483647
    : isUuid(value);
  const cursor = valid ? value : null;
  const newer = !!cursor && params.has("newer");
  const order = newer ? asc : desc;

  if (signIns) {
    const email = params.get("email")?.trim().slice(0, 320) || "";
    const requested = params.get("source");
    const source =
      requested === "staff" || requested === "portal" ? requested : null;
    // Serial primary key provides stable, indexed insertion order.
    const rows = await db
      .select({
        id: logins.id,
        createdAt: logins.createdAt,
        email: logins.email,
        success: logins.success,
        source: logins.source,
      })
      .from(logins)
      .where(
        and(
          email ? sql`lower(${logins.email}) = lower(${email})` : undefined,
          source ? eq(logins.source, source) : undefined,
          cursor ? (newer ? gt : lt)(logins.id, Number(cursor)) : undefined,
        ),
      )
      .orderBy(order(logins.id))
      .limit(PAGE_SIZE + 1);
    const result = page(rows, cursor, newer);
    return {
      view: "sign-ins" as const,
      filter: email,
      source,
      ...result,
      rows: result.rows.map((row) => ({
        ...row,
        email: displayEmail(row.email),
      })),
    };
  }

  const job = params.get("job")?.trim().slice(0, 100) || "";
  // Look up the cursor timestamp in Postgres to retain microsecond precision.
  // The UUID breaks ties for requests recorded at the same time.
  const boundary = cursor
    ? sql`(${files.createdAt}, ${files.id}) ${newer ? sql`>` : sql`<`}
          (select ${files.createdAt}, ${files.id} from ${files} where ${files.id} = ${cursor})`
    : undefined;
  const rows = await db
    .select({
      id: files.id,
      createdAt: files.createdAt,
      source: files.source,
      userId: files.userId,
      email: sql<string | null>`case when ${files.source} = 'portal'
        then ${memberEmail(files.userId)} else ${users.email} end`,
      accountId: files.accountId,
      accountName: organizations.name,
      accountType: accounts.type,
      job: files.orderNumber,
      action: files.action,
      fileName: files.fileName,
      details: files.details,
    })
    .from(files)
    .leftJoin(users, and(eq(files.source, "staff"), eq(files.userId, users.id)))
    .leftJoin(accounts, eq(files.accountId, accounts.id))
    .leftJoin(organizations, eq(accounts.organizationId, organizations.id))
    .where(and(job ? eq(files.orderNumber, job) : undefined, boundary))
    .orderBy(order(files.createdAt), order(files.id))
    .limit(PAGE_SIZE + 1);
  const result = page(rows, cursor, newer);
  return {
    view: "files" as const,
    filter: job,
    source: null,
    ...result,
    rows: result.rows.map((row) => ({
      ...row,
      fileName: label(row.fileName),
      details: manifest(row.details),
    })),
  };
}
