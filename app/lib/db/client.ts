import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";
import { getEnv } from "../env.server.js";
import {
  getAppDatabaseMaxConnections,
  isSupabaseSessionPooler,
} from "./connection-string.server.js";

const connectionString = getEnv("DATABASE_URL") ?? "";

/** Transaction pooler / PgBouncer (e.g. Supabase :6543) breaks prepared statements for some queries. */
const useTransactionPool =
  /pooler\.supabase\.com/i.test(connectionString) ||
  connectionString.includes(":6543");

// Disable SSL for local/CI Postgres (localhost, 127.0.0.1) or when DATABASE_SSL=false.
// All remote/Supabase connections still require SSL.
const isLocalHost = /localhost|127\.0\.0\.1/.test(connectionString);
const sslMode: "require" | false =
  isLocalHost || getEnv("DATABASE_SSL") === "false" ? false : "require";

if (
  isSupabaseSessionPooler(connectionString) &&
  !getEnv("DATABASE_DIRECT_URL")
) {
  console.warn(
    "[DB] DATABASE_URL uses Supabase session pooler without DATABASE_DIRECT_URL. " +
      "Set DATABASE_DIRECT_URL for pg-boss workers to avoid connection limit errors.",
  );
}

export const client = postgres(connectionString, {
  ssl: sslMode,
  max: getAppDatabaseMaxConnections(),
  connect_timeout: 60,
  /** Per-session budget for slow networks; host may still enforce a lower cap. */
  connection: {
    application_name: "subtract-admin",
    statement_timeout: 60_000,
  },
  prepare: getEnv("DATABASE_USE_PREPARE") === "true" ? true : !useTransactionPool,
});
const connection = drizzle(client, { schema });

type Database = typeof connection;
type Scope = { db: Database; open: boolean; pending: PromiseLike<unknown>[] };
const scopes = new AsyncLocalStorage<Scope>();

/**
 * The app's database. Inside `runScoped` it is that scope's transaction, so
 * shared queries run there without taking an executor.
 */
export const db = new Proxy(connection, {
  get: (target, key) => Reflect.get(scopes.getStore()?.db ?? target, key),
});

/**
 * The part of a postgres.js client that Drizzle uses, limited to one scope.
 * postgres.js would otherwise still run a late query on the pooled connection
 * after COMMIT, with the pool's own role or inside someone else's transaction.
 */
function scopedClient(sql: postgres.TransactionSql, scope: Scope): unknown {
  function track<T extends PromiseLike<unknown>>(start: () => T) {
    if (!scope.open) throw new Error("This database scope has ended");
    const query = start();
    scope.pending.push(query);
    return query;
  }
  const savepoint = (work: (nested: unknown) => unknown) =>
    track(() => sql.savepoint((nested) => work(scopedClient(nested, scope))));
  return {
    options: client.options,
    unsafe: (query: string, params?: never[]) =>
      track(() => sql.unsafe(query, params)),
    begin: savepoint,
    savepoint,
  };
}

/**
 * Runs `prepare`, then `work`, in one transaction that `db` resolves to for all
 * of `work`. Work left running afterwards gets an error, not the pool. Portal
 * code should call `withPortalDatabase`.
 */
export async function runScoped<T>(
  prepare: (tx: Database) => Promise<void>,
  work: () => Promise<T>,
): Promise<T> {
  if (scopes.getStore()) throw new Error("Database scopes cannot be nested");
  const result = await client.begin(async (sql) => {
    const scope = { open: true, pending: [] } as unknown as Scope;
    scope.db = drizzle(scopedClient(sql, scope) as typeof client, { schema });
    try {
      await prepare(scope.db);
      return await scopes.run(scope, work);
    } finally {
      scope.open = false;
      // Queries already sent must finish before COMMIT or ROLLBACK.
      await Promise.allSettled(scope.pending);
    }
  });
  return result as T;
}
