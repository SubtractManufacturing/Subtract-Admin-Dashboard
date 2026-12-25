/**
 * Everything an outbound email needs, in real rows: feature flag, settings,
 * sender identity, template, customer, quote or order, and a staff sender.
 *
 * `ownEmailConfig()` takes over the global email configuration for the file
 * (serial layer only) and puts back what it found.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach } from "vitest";

import { db } from "~/lib/db";
import {
  attachments,
  emailIdentities,
  emailSettings,
  emailTemplates,
  eventLogs,
  featureFlags,
  orderAttachments,
  orders,
  quoteAttachments,
  quotes,
  sentEmailAttachments,
  sentEmails,
  users,
  type SentEmail,
} from "~/lib/db/schema";
import type { EmailContextKey } from "~/lib/email/email-context-registry";
import type { EmailEnqueueAuth } from "~/lib/email/handlers/quote-send-email.server";
import { FEATURE_FLAGS } from "~/lib/featureFlags";
import type { AccountProfileInput } from "~/lib/organizations/types";
import { createTestCustomer, deleteTestOrganizations } from "./seed-organizations";

const OWNED_FLAGS = [
  FEATURE_FLAGS.OUTBOUND_EMAIL_ENABLED,
  FEATURE_FLAGS.STRIPE_PAYMENT_LINKS,
  FEATURE_FLAGS.EMAIL_EXAMPLE_LAYOUTS_DEV,
];

type SettingKey =
  | "outbound_delay_minutes"
  | "recipient_override"
  | "outbound_global_bcc"
  | "outbound_approval_required"
  | "outbound_approval_role_slugs"
  | "email_list_max_age_hours";

async function setFlag(key: string, enabled: boolean) {
  await db
    .insert(featureFlags)
    .values({ key, name: key, enabled })
    .onConflictDoUpdate({ target: featureFlags.key, set: { enabled } });
}

export function ownEmailConfig() {
  let savedFlags: Array<typeof featureFlags.$inferSelect> = [];
  let savedSettings: Array<typeof emailSettings.$inferSelect> = [];
  let savedContexts: Array<{ id: number; contextKey: string | null }> = [];
  const identityIds: number[] = [];

  async function dropOwnTemplates() {
    if (identityIds.length > 0) {
      await db.delete(emailTemplates).where(inArray(emailTemplates.emailIdentityId, identityIds));
      await db.delete(emailIdentities).where(inArray(emailIdentities.id, identityIds));
      identityIds.length = 0;
    }
  }

  beforeAll(async () => {
    savedFlags = await db.select().from(featureFlags).where(inArray(featureFlags.key, OWNED_FLAGS));
    savedSettings = await db.select().from(emailSettings);
    savedContexts = await db
      .select({ id: emailTemplates.id, contextKey: emailTemplates.contextKey })
      .from(emailTemplates)
      .where(isNotNull(emailTemplates.contextKey));
    if (savedContexts.length > 0) await db.update(emailTemplates).set({ contextKey: null });
  });

  beforeEach(async () => {
    await dropOwnTemplates();
    await db.delete(emailSettings);
    await setFlag(FEATURE_FLAGS.OUTBOUND_EMAIL_ENABLED, true);
    await setFlag(FEATURE_FLAGS.STRIPE_PAYMENT_LINKS, false);
    await setFlag(FEATURE_FLAGS.EMAIL_EXAMPLE_LAYOUTS_DEV, false);
  });

  afterAll(async () => {
    await dropOwnTemplates();
    await db.delete(emailSettings);
    if (savedSettings.length > 0) await db.insert(emailSettings).values(savedSettings);
    await db.delete(featureFlags).where(inArray(featureFlags.key, OWNED_FLAGS));
    if (savedFlags.length > 0) await db.insert(featureFlags).values(savedFlags);
    for (const row of savedContexts) {
      await db.update(emailTemplates).set({ contextKey: row.contextKey }).where(eq(emailTemplates.id, row.id));
    }
  });

  return {
    setOutboundEnabled: (enabled: boolean) => setFlag(FEATURE_FLAGS.OUTBOUND_EMAIL_ENABLED, enabled),

    async setSetting(key: SettingKey, value: string | null) {
      await db
        .insert(emailSettings)
        .values({ key, value, kind: "operational" })
        .onConflictDoUpdate({ target: emailSettings.key, set: { value } });
    },

    async setSnippet(key: string, value: string) {
      await db.insert(emailSettings).values({ key, value, kind: "merge" });
    },

    async createIdentity(overrides: Partial<typeof emailIdentities.$inferInsert> = {}) {
      const [identity] = await db
        .insert(emailIdentities)
        .values({
          fromEmail: `quotes-${randomUUID().slice(0, 8)}@subtract.example`,
          fromDisplayName: "Subtract Quotes",
          replyToEmail: "sales@subtract.example",
          ...overrides,
        })
        .returning();
      identityIds.push(identity.id);
      return identity;
    },

    async createTemplate(
      contextKey: EmailContextKey | null,
      overrides: Partial<typeof emailTemplates.$inferInsert> = {},
    ) {
      const identityId = overrides.emailIdentityId ?? (await this.createIdentity()).id;
      const [template] = await db
        .insert(emailTemplates)
        .values({
          slug: `test-${randomUUID()}`,
          name: "Test template",
          layoutSlug: "branded-markdown",
          contextKey,
          subjectTemplate: "About {{documentNumber}}",
          bodyCopy: { body: "Hello {{customerName}}, this is about {{documentNumber}}." },
          ...overrides,
          emailIdentityId: identityId,
        })
        .returning();
      return template;
    },
  };
}

export async function seedSender(name: string | null = "Sam Sender"): Promise<EmailEnqueueAuth> {
  const id = randomUUID();
  const email = `sender-${id}@staff.example`;
  await db.insert(users).values({ id, email, name, role: "Admin", status: "active" });
  return {
    user: {
      id,
      email,
      app_metadata: {},
      user_metadata: {},
      aud: "authenticated",
      created_at: "2026-01-01T00:00:00.000Z",
    } as EmailEnqueueAuth["user"],
    userDetails: { id, email, name, role: "Admin" },
  };
}

/** Quotes, orders, files and customers for one file; `cleanup` removes them and their emails. */
export function emailEntities() {
  const organizationIds: string[] = [];
  const quoteIds: number[] = [];
  const orderIds: number[] = [];
  const attachmentIds: string[] = [];
  const emailIds: number[] = [];

  async function customer(input: AccountProfileInput = {}) {
    const row = await createTestCustomer({
      name: "Acme Robotics",
      kind: "business",
      contactName: "Ada Lovelace",
      email: `ada-${randomUUID().slice(0, 8)}@acme.example`,
      ...input,
    });
    organizationIds.push(row.organizationId);
    return row;
  }

  afterAll(async () => {
    const entities = [
      quoteIds.length > 0
        ? and(eq(sentEmails.entityType, "quote"), inArray(sentEmails.entityId, quoteIds.map(String)))
        : undefined,
      orderIds.length > 0
        ? and(eq(sentEmails.entityType, "order"), inArray(sentEmails.entityId, orderIds.map(String)))
        : undefined,
      emailIds.length > 0 ? inArray(sentEmails.id, emailIds) : undefined,
    ].filter((clause) => clause !== undefined);
    if (entities.length > 0) {
      const rows = await db.select({ id: sentEmails.id }).from(sentEmails).where(or(...entities));
      const ids = rows.map((row) => row.id);
      if (ids.length > 0) {
        await db.delete(sentEmailAttachments).where(inArray(sentEmailAttachments.sentEmailId, ids));
        await db.delete(sentEmails).where(inArray(sentEmails.id, ids));
      }
    }
    if (quoteIds.length > 0) {
      await db.delete(eventLogs).where(and(eq(eventLogs.entityType, "quote"), inArray(eventLogs.entityId, quoteIds.map(String))));
      await db.delete(quoteAttachments).where(inArray(quoteAttachments.quoteId, quoteIds));
      await db.delete(quotes).where(inArray(quotes.id, quoteIds));
    }
    if (orderIds.length > 0) {
      await db.delete(eventLogs).where(and(eq(eventLogs.entityType, "order"), inArray(eventLogs.entityId, orderIds.map(String))));
      await db.delete(orderAttachments).where(inArray(orderAttachments.orderId, orderIds));
      await db.delete(orders).where(inArray(orders.id, orderIds));
    }
    if (attachmentIds.length > 0) {
      await db.delete(attachments).where(inArray(attachments.id, attachmentIds));
    }
    await deleteTestOrganizations(organizationIds);
  });

  return {
    customer,

    async quote(
      overrides: Partial<typeof quotes.$inferInsert> = {},
      customerInput: AccountProfileInput = {},
    ) {
      const account = await customer(customerInput);
      const [quote] = await db
        .insert(quotes)
        .values({
          quoteNumber: `QT-${randomUUID().slice(0, 8)}`,
          customerAccountId: account.id,
          status: "Draft",
          subtotal: "100.00",
          total: "100.00",
          ...overrides,
        })
        .returning();
      quoteIds.push(quote.id);
      return { ...quote, customerEmail: account.email, entityId: String(quote.id) };
    },

    async order(
      overrides: Partial<typeof orders.$inferInsert> = {},
      customerInput: AccountProfileInput = {},
    ) {
      const account = await customer(customerInput);
      const [order] = await db
        .insert(orders)
        .values({
          orderNumber: `ORD-${randomUUID().slice(0, 8)}`,
          customerAccountId: account.id,
          totalPrice: "250.00",
          ...overrides,
        })
        .returning();
      orderIds.push(order.id);
      return { ...order, customerEmail: account.email, entityId: String(order.id) };
    },

    /** Records a file, linked to a quote or an order when one is given. */
    async file(
      input: Partial<typeof attachments.$inferInsert> = {},
      owner: { quoteId?: number; orderId?: number } = {},
    ) {
      const [file] = await db
        .insert(attachments)
        .values({
          s3Bucket: "rfq-contract",
          s3Key: `test-email/${randomUUID()}/quote.pdf`,
          fileName: "quote.pdf",
          contentType: "application/pdf",
          fileSize: 100,
          ...input,
        })
        .returning();
      attachmentIds.push(file.id);
      if (owner.quoteId) await db.insert(quoteAttachments).values({ quoteId: owner.quoteId, attachmentId: file.id });
      if (owner.orderId) await db.insert(orderAttachments).values({ orderId: owner.orderId, attachmentId: file.id });
      return file;
    },

    /** A stored outbound message, as the enqueue path would have left it. */
    async email(overrides: Partial<typeof sentEmails.$inferInsert> = {}): Promise<SentEmail> {
      const [row] = await db
        .insert(sentEmails)
        .values({
          contextKey: "order_confirmation",
          entityType: "order",
          entityId: "0",
          idempotencyKey: randomUUID(),
          fromEmail: "quotes@subtract.example",
          fromDisplayName: "Subtract Quotes",
          subject: "Your order",
          toAddresses: ["buyer@acme.example"],
          htmlBody: "<p>Thanks</p>",
          textBody: "Thanks",
          source: "user",
          status: "queued",
          ...overrides,
        })
        .returning();
      emailIds.push(row.id);
      return row;
    },
  };
}

export async function emailsFor(entityType: "quote" | "order", entityId: number | string): Promise<SentEmail[]> {
  return db
    .select()
    .from(sentEmails)
    .where(and(eq(sentEmails.entityType, entityType), eq(sentEmails.entityId, String(entityId))))
    .orderBy(sentEmails.id);
}

export async function reloadEmail(id: number): Promise<SentEmail> {
  const [row] = await db.select().from(sentEmails).where(eq(sentEmails.id, id));
  return row;
}
