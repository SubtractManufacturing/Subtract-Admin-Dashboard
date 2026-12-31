/** Adds and removes one test's rows and its sign-in. Everything is found by generated ids. */
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { and, eq, inArray, like, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import {
  accounts,
  attachments,
  developerSettings,
  eventLogs,
  jobReservations,
  loginAuditLogs,
  orderAttachments,
  orderLineItems,
  orders,
  organizations,
  parts,
  portalAccessChanges,
  portalAccessLogs,
  portalInvitations,
  portalMemberships,
  users,
  vendorJobFeedback,
  vendorJobUpdates,
} from "../../app/lib/db/schema";
import { databaseUrl, supabase } from "./env";
import { totp } from "./totp";

export function connect() {
  const client = postgres(databaseUrl(), { max: 2, connect_timeout: 15 });
  // The driver parses the address its own way, so check where it will connect.
  if (!client.options.host.every((host) => ["localhost", "127.0.0.1"].includes(host)))
    throw new Error("PORTAL_E2E_DATABASE_URL must use localhost or 127.0.0.1");
  return { db: drizzle(client), close: () => client.end() };
}

export type Database = ReturnType<typeof connect>["db"];
export type ShopData = ReturnType<typeof newShop>;

const stateless = { auth: { autoRefreshToken: false, persistSession: false } };

function signIns() {
  const { url, serviceRoleKey } = supabase();
  return createClient(url, serviceRoleKey, stateless).auth.admin;
}

/** Chosen before anything is written, so a half-made shop can still be removed. */
export function newShop() {
  const tag = randomUUID().slice(0, 8);
  return {
    userId: randomUUID(),
    organizationId: randomUUID(),
    accountId: randomUUID(),
    partId: randomUUID(),
    name: `E2E Shop ${tag}`,
    email: `e2e-portal-${tag}@example.test`,
    password: `Aa1-${randomUUID()}`,
    orderNumber: `E2E-${tag}`,
    partName: `E2E Bracket ${tag}`,
    otherOrganizationId: randomUUID(),
    otherAccountId: randomUUID(),
    otherName: `E2E Other ${tag}`,
    otherOrderNumber: `E2E-OTHER-${tag}`,
    /** Board jobs this test added. Dibs leaves them unassigned, so only these ids find them. */
    boardOrderIds: [] as number[],
  };
}

/** Dibs and reports notify staff through a webhook kept in the database. */
async function refuseDiscord(db: Database) {
  const found = await db
    .select({ key: developerSettings.key })
    .from(developerSettings)
    .where(like(developerSettings.value, "%/api/webhooks/%"));
  if (found.length)
    throw new Error(`Remove ${found.map((row) => row.key).join(", ")} from the test database: tests would post to Discord`);
}

export async function addShop(db: Database, shop: ShopData) {
  await refuseDiscord(db);
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values([
      { id: shop.organizationId, kind: "business", name: shop.name },
      { id: shop.otherOrganizationId, kind: "business", name: shop.otherName },
    ]);
    await tx.insert(accounts).values([
      { id: shop.accountId, organizationId: shop.organizationId, type: "vendor" },
      { id: shop.otherAccountId, organizationId: shop.otherOrganizationId, type: "vendor" },
    ]);
    await tx
      .insert(portalMemberships)
      .values({ userId: shop.userId, accountId: shop.accountId, email: shop.email });
    const [own] = await tx
      .insert(orders)
      .values([
        { orderNumber: shop.orderNumber, vendorAccountId: shop.accountId, status: "Pending" },
        { orderNumber: shop.otherOrderNumber, vendorAccountId: shop.otherAccountId, status: "Pending" },
      ])
      .returning({ id: orders.id });
    await tx.insert(parts).values({ id: shop.partId, partName: shop.partName });
    await tx
      .insert(orderLineItems)
      .values({ orderId: own.id, partId: shop.partId, quantity: 2, unitPrice: "0" });
  });
  const { error } = await signIns().createUser({
    id: shop.userId,
    email: shop.email,
    password: shop.password,
    email_confirm: true,
  });
  if (error) throw new Error(`Could not create the sign-in: ${error.code ?? error.message}`);
}

/** Gives the same person an ordinary staff record, as accepting a staff invitation does. */
export async function addStaff(db: Database, shop: ShopData) {
  await db.insert(users).values({ id: shop.userId, email: shop.email, role: "User", status: "active" });
}

/** Sets up an authenticator app and returns its secret. Leaves no session behind. */
export async function addAuthenticator(shop: ShopData): Promise<string> {
  const { url, anonKey } = supabase();
  const { auth } = createClient(url, anonKey, stateless);
  const fail = (step: string, error: { code?: string; message: string }) =>
    new Error(`Could not ${step}: ${error.code ?? error.message}`);

  const signedIn = await auth.signInWithPassword({ email: shop.email, password: shop.password });
  if (signedIn.error) throw fail("sign in to add an authenticator", signedIn.error);
  const { data, error } = await auth.mfa.enroll({ factorType: "totp" });
  if (error) throw fail("enroll an authenticator", error);
  const { secret } = data.totp;
  const verified = await auth.mfa.challengeAndVerify({ factorId: data.id, code: totp(secret) });
  if (verified.error) throw fail("verify the authenticator", verified.error);
  const ended = await auth.signOut({ scope: "local" });
  if (ended.error) throw fail("sign out after adding an authenticator", ended.error);
  return secret;
}

/** Statuses of the person's authenticators, including any left half set up. */
export async function authenticators(shop: ShopData) {
  const { data, error } = await signIns().mfa.listFactors({ userId: shop.userId });
  if (error) throw new Error(`Could not list authenticators: ${error.code ?? error.message}`);
  return data.factors.map(({ status }) => status);
}

/** Posts an unassigned job that any shop can see and call Dibs on. */
export async function addBoardJob(db: Database, shop: ShopData) {
  const orderNumber = `E2E-BOARD-${randomUUID().slice(0, 8)}`;
  const id = await db.transaction(async (tx) => {
    const [order] = await tx
      .insert(orders)
      .values({ orderNumber, status: "Waiting_For_Shop_Selection", leadTime: 5, vendorPay: "100.00" })
      .returning({ id: orders.id });
    await tx
      .insert(orderLineItems)
      .values({ orderId: order.id, name: `Part for ${orderNumber}`, quantity: 1, unitPrice: "0" });
    return order.id;
  });
  // Only a committed job of our own is ever removed.
  shop.boardOrderIds.push(id);
  return orderNumber;
}

export async function removeShop(db: Database, shop: ShopData) {
  const results = await Promise.allSettled([removeRows(db, shop), removeUser(shop.userId)]);
  const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
  if (errors.length) throw new AggregateError(errors, `Could not remove ${shop.name}: ${errors.join("; ")}`);
}

async function removeUser(userId: string) {
  const { error } = await signIns().deleteUser(userId);
  if (error && error.status !== 404)
    throw new Error(`Could not delete the sign-in: ${error.code ?? error.message}`);
}

async function removeRows(db: Database, shop: ShopData) {
  const shops = [shop.accountId, shop.otherAccountId];
  const businesses = [shop.organizationId, shop.otherOrganizationId];
  await db.transaction(async (tx) => {
    // The app locks a business before its members, so do the same. A request
    // still in flight then finishes first or is refused, and adds nothing later.
    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(inArray(organizations.id, businesses))
      .orderBy(organizations.id)
      .for("update");
    await tx.delete(portalMemberships).where(inArray(portalMemberships.accountId, shops));
    await tx.delete(portalInvitations).where(inArray(portalInvitations.accountId, shops));
    await tx.delete(portalAccessChanges).where(inArray(portalAccessChanges.accountId, shops));
    await tx.delete(portalAccessLogs).where(inArray(portalAccessLogs.accountId, shops));
    await tx
      .delete(loginAuditLogs)
      .where(or(eq(loginAuditLogs.email, shop.email), eq(loginAuditLogs.userId, shop.userId)));
    await tx.delete(jobReservations).where(inArray(jobReservations.vendorAccountId, shops));
    await tx.delete(vendorJobUpdates).where(inArray(vendorJobUpdates.vendorAccountId, shops));
    await tx.delete(vendorJobFeedback).where(inArray(vendorJobFeedback.vendorAccountId, shops));

    const jobs = await tx
      .select({ id: orders.id })
      .from(orders)
      .where(
        or(
          inArray(orders.vendorAccountId, shops),
          inArray(orders.id, shop.boardOrderIds),
        ),
      );
    const jobIds = jobs.map((job) => job.id);
    const files = await tx
      .delete(orderAttachments)
      .where(inArray(orderAttachments.orderId, jobIds))
      .returning({ id: orderAttachments.attachmentId });
    if (files.length)
      await tx.delete(attachments).where(inArray(attachments.id, files.map((file) => file.id)));
    await tx.delete(eventLogs).where(
      or(
        eq(eventLogs.portalUserId, shop.userId),
        eq(eventLogs.userId, shop.userId),
        and(eq(eventLogs.entityType, "order"), inArray(eventLogs.entityId, jobIds.map(String))),
      ),
    );
    await tx.delete(orderLineItems).where(inArray(orderLineItems.orderId, jobIds));
    await tx.delete(orders).where(inArray(orders.id, jobIds));
    await tx.delete(parts).where(eq(parts.id, shop.partId));
    await tx.delete(accounts).where(inArray(accounts.id, shops));
    await tx.delete(organizations).where(inArray(organizations.id, businesses));
    await tx.delete(users).where(eq(users.id, shop.userId));
  });
}
