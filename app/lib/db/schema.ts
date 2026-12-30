import { sql } from "drizzle-orm";
import {
  pgTable,
  serial,
  text,
  timestamp,
  integer,
  numeric,
  pgEnum,
  uuid,
  primaryKey,
  boolean,
  jsonb,
  index,
  uniqueIndex,
  foreignKey,
  check,
  unique,
  pgPolicy,
  pgRole,
  pgView,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

export const quoteStatusEnum = pgEnum("quote_status", [
  "RFQ",
  "Draft",
  "Sent",
  "Accepted",
  "Rejected",
  "Dropped",
  "Expired",
]);
export const leadTimeEnum = pgEnum("lead_time", [
  "Standard",
  "Expedited",
  "Custom",
]);
export const orderStatusEnum = pgEnum("order_status", [
  "Pending",
  "Waiting_For_Shop_Selection",
  "In_Production",
  "In_Inspection",
  "Shipped",
  "Delivered",
  "Completed",
  "Cancelled",
  "Archived",
]);
export const userRoleEnum = pgEnum("user_role", ["User", "Admin", "Dev"]);
export const USER_ROLES = userRoleEnum.enumValues;
export type UserRole = (typeof userRoleEnum.enumValues)[number];
export const userStatusEnum = pgEnum("user_status", [
  "pending",
  "active",
  "disabled",
]);

export const sentEmailStatusEnum = pgEnum("sent_email_status", [
  "queued",
  "sending",
  "sent",
  "failed",
  "bounced",
  "pending_approval",
  "rejected",
]);
export const sentEmailEntityTypeEnum = pgEnum("sent_email_entity_type", [
  "quote",
  "order",
  "invoice",
]);
export const sentEmailSourceEnum = pgEnum("sent_email_source", [
  "user",
  "system",
]);

export const emailSettingKindEnum = pgEnum("email_setting_kind", [
  "operational",
  "merge",
]);

export const attachmentSourceEnum = pgEnum("attachment_source", [
  "user_upload",
  "generated",
  "system",
]);

export const attachmentDocumentKindEnum = pgEnum("attachment_document_kind", [
  "quote",
  "invoice",
  "purchase_order",
  "customer_purchase_order",
  "packing_slip",
  "order_confirmation",
  "rfq_intake_archive",
]);

export const communicationMethodEnum = pgEnum("communication_method", [
  "call",
  "text",
  "email",
  "social_media_dm",
]);

export const rfqImportStatusEnum = pgEnum("rfq_import_status", [
  "pending",
  "processing",
  "retry_scheduled",
  "permanent_failure",
  "cleanup_pending",
  "completed",
]);

export const actionItemTypeEnum = pgEnum("action_item_type", [
  "rfq_import_failure",
  "customer_match_review",
]);

export const actionItemStatusEnum = pgEnum("action_item_status", [
  "active",
  "resolved",
]);

export const users = pgTable("users", {
  id: text("id").primaryKey(), // Will match Supabase auth.users.id
  name: text("name"),
  email: text("email").notNull(),
  role: userRoleEnum("role").default("User").notNull(),
  status: userStatusEnum("status").default("active").notNull(),
  isArchived: boolean("is_archived").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}).enableRLS();

export const customers = pgTable(
  "customers",
  {
    id: serial("id").primaryKey(),
    displayName: text("display_name").notNull(),

    // Contact info
    companyName: text("company_name"),
    contactName: text("contact_name"),
    title: text("title"),
    email: text("email"),
    phone: text("phone"),
    isPrimaryContact: boolean("is_primary_contact").default(false),

    // Billing address (structured for shipping integrations)
    billingAddressLine1: text("billing_address_line1"),
    billingAddressLine2: text("billing_address_line2"),
    billingCity: text("billing_city"),
    billingState: text("billing_state"),
    billingPostalCode: text("billing_postal_code"),
    billingCountry: text("billing_country").default("US"),

    // Shipping address (structured for shipping integrations)
    shippingAddressLine1: text("shipping_address_line1"),
    shippingAddressLine2: text("shipping_address_line2"),
    shippingCity: text("shipping_city"),
    shippingState: text("shipping_state"),
    shippingPostalCode: text("shipping_postal_code"),
    shippingCountry: text("shipping_country").default("US"),

    // Business terms
    paymentTerms: text("payment_terms"),

    // Set when this Customer was merged into another one (it is also archived).
    // Pointers can chain (A -> B -> C); follow them to the final active survivor.
    mergedIntoCustomerId: integer("merged_into_customer_id").references(
      (): AnyPgColumn => customers.id,
    ),

    isArchived: boolean("is_archived").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    companyNameIdx: index("customers_company_name_idx").on(table.companyName),
    activeEmailIdx: index("customers_active_email_idx")
      .on(sql`lower(trim(${table.email}))`)
      .where(sql`${table.isArchived} = false and ${table.email} is not null`),
  })
).enableRLS();

/**
 * Every normalized email a Customer is known by (see `normalizeEmail`). The
 * primary email is kept here too so intake matching reads a single source.
 * Deliberately NOT unique on `email`: existing data may already hold several
 * active Customers sharing an email; the merge tool is what cleans that up.
 */
export const customerEmailAliases = pgTable(
  "customer_email_aliases",
  {
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id),
    email: text("email").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.customerId, table.email] }),
    emailIdx: index("customer_email_aliases_email_idx").on(table.email),
  })
).enableRLS();

export const vendors = pgTable(
  "vendors",
  {
    id: serial("id").primaryKey(),
    displayName: text("display_name").notNull(),

    // Contact info
    companyName: text("company_name"),
    contactName: text("contact_name"),
    title: text("title"),
    email: text("email"),
    phone: text("phone"),
    isPrimaryContact: boolean("is_primary_contact").default(false),

    // Billing address (structured for shipping integrations)
    billingAddressLine1: text("billing_address_line1"),
    billingAddressLine2: text("billing_address_line2"),
    billingCity: text("billing_city"),
    billingState: text("billing_state"),
    billingPostalCode: text("billing_postal_code"),
    billingCountry: text("billing_country").default("US"),

    // Shipping address (structured for shipping integrations)
    shippingAddressLine1: text("shipping_address_line1"),
    shippingAddressLine2: text("shipping_address_line2"),
    shippingCity: text("shipping_city"),
    shippingState: text("shipping_state"),
    shippingPostalCode: text("shipping_postal_code"),
    shippingCountry: text("shipping_country").default("US"),

    // Business terms
    paymentTerms: text("payment_terms"),

    // Legacy fields
    address: text("address"), // Keep for now, can migrate data later
    notes: text("notes"),
    discordId: text("discord_id"),

    isArchived: boolean("is_archived").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    companyNameIdx: index("vendors_company_name_idx").on(table.companyName),
  })
).enableRLS();

// ---------------------------------------------------------------------------
// Organizations, Contacts and Accounts (ADR-0013)
//
// Staged cutover (ADR-0014): in Shadow these tables are a copy of `customers`
// and `vendors`, written only by Sync. Nothing else reads or writes them yet.
//
// They hold names, emails and addresses, so each has row-level security
// enabled with no policy, like `action_items`: the app's own database role
// reads and writes them, and nothing reaches them through Supabase's Data API.
// ---------------------------------------------------------------------------

export const organizationKindEnum = pgEnum("organization_kind", [
  "business",
  "individual",
]);
export type OrganizationKind = (typeof organizationKindEnum.enumValues)[number];

export const accountTypeEnum = pgEnum("account_type", ["customer", "vendor"]);
export type AccountType = (typeof accountTypeEnum.enumValues)[number];

/** A business, or an individual buyer stored as a thin Organization. */
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: organizationKindEnum("kind").notNull(),
    name: text("name").notNull(),
    phone: text("phone"),
    website: text("website"),
    // Set when merged into another Organization (it is also archived).
    // Pointers can chain; follow them to the final active survivor.
    mergedIntoOrganizationId: uuid("merged_into_organization_id").references(
      (): AnyPgColumn => organizations.id,
    ),
    /** The `customers.id` this Organization is the copy of. Not a foreign key: the old row may be deleted. */
    legacyCustomerId: integer("legacy_customer_id"),
    /** The `vendors.id` this Organization is the copy of. Not a foreign key. */
    legacyVendorId: integer("legacy_vendor_id"),
    isArchived: boolean("is_archived").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    nameIdx: index("organizations_name_idx").on(table.name),
    legacyCustomerIdx: uniqueIndex("organizations_legacy_customer_id_idx").on(
      table.legacyCustomerId,
    ),
    legacyVendorIdx: uniqueIndex("organizations_legacy_vendor_id_idx").on(
      table.legacyVendorId,
    ),
  }),
).enableRLS();

/** A person. A Contact is a CRM record, not an authenticated user. */
export const contacts = pgTable(
  "contacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name"),
    title: text("title"),
    /** Primary email as entered; its normalized form is also an alias row. */
    email: text("email"),
    phone: text("phone"),
    discordId: text("discord_id"),
    mergedIntoContactId: uuid("merged_into_contact_id").references(
      (): AnyPgColumn => contacts.id,
    ),
    isArchived: boolean("is_archived").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    activeEmailIdx: index("contacts_active_email_idx")
      .on(sql`lower(trim(${table.email}))`)
      .where(sql`${table.isArchived} = false and ${table.email} is not null`),
  }),
).enableRLS();

/** Which Contacts belong to which Organizations. */
export const organizationContacts = pgTable(
  "organization_contacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    contactId: uuid("contact_id")
      .notNull()
      .references(() => contacts.id),
    /** Role or title at this Organization; may differ from `contacts.title`. */
    role: text("role"),
    isPrimary: boolean("is_primary").default(false).notNull(),
    isArchived: boolean("is_archived").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    orgContactIdx: uniqueIndex("organization_contacts_org_contact_idx").on(
      table.organizationId,
      table.contactId,
    ),
    contactIdx: index("organization_contacts_contact_idx").on(table.contactId),
    onePrimaryIdx: uniqueIndex("organization_contacts_one_primary_idx")
      .on(table.organizationId)
      .where(sql`${table.isPrimary} = true and ${table.isArchived} = false`),
  }),
).enableRLS();

/**
 * Every normalized email a Contact is known by (see `normalizeEmail`),
 * including the primary email. Replaces `customer_email_aliases`. Not unique
 * on `email`: duplicates are cleaned up through the merge tool (ADR-0012).
 */
export const contactEmailAliases = pgTable(
  "contact_email_aliases",
  {
    contactId: uuid("contact_id")
      .notNull()
      .references(() => contacts.id),
    email: text("email").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.contactId, table.email] }),
    emailIdx: index("contact_email_aliases_email_idx").on(table.email),
  }),
).enableRLS();

/** Addresses of an Organization; at most one active default shipping address. */
export const addresses = pgTable(
  "addresses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    label: text("label"),
    line1: text("line1"),
    line2: text("line2"),
    city: text("city"),
    state: text("state"),
    postalCode: text("postal_code"),
    country: text("country").default("US"),
    lastUsedAt: timestamp("last_used_at"),
    isDefaultShipping: boolean("is_default_shipping").default(false).notNull(),
    isArchived: boolean("is_archived").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    organizationIdx: index("addresses_organization_idx").on(table.organizationId),
    oneDefaultShippingIdx: uniqueIndex("addresses_one_default_shipping_idx")
      .on(table.organizationId)
      .where(sql`${table.isDefaultShipping} = true and ${table.isArchived} = false`),
  }),
).enableRLS();

/** A role an Organization plays: a customer account or a vendor account. */
export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    type: accountTypeEnum("type").notNull(),
    paymentTerms: text("payment_terms"),
    billingAddressId: uuid("billing_address_id").references(() => addresses.id),
    // Vendor-only fields; customer accounts leave them null.
    discordId: text("discord_id"),
    legacyAddress: text("legacy_address"),
    notes: text("notes"),
    /** Blocks every portal member of this account until staff explicitly restore it. */
    portalSuspendedAt: timestamp("portal_suspended_at"),
    /** The `customers.id` this account is the copy of. Not a foreign key: the old row may be deleted. */
    legacyCustomerId: integer("legacy_customer_id"),
    /** The `vendors.id` this account is the copy of. Not a foreign key. */
    legacyVendorId: integer("legacy_vendor_id"),
    isArchived: boolean("is_archived").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    orgTypeIdx: uniqueIndex("accounts_organization_type_idx").on(
      table.organizationId,
      table.type,
    ),
    // Target of the composite foreign keys that pin a reference to one type.
    idTypeUnique: unique("accounts_id_type_unique").on(table.id, table.type),
    legacyCustomerIdx: uniqueIndex("accounts_legacy_customer_id_idx").on(
      table.legacyCustomerId,
    ),
    legacyVendorIdx: uniqueIndex("accounts_legacy_vendor_id_idx").on(
      table.legacyVendorId,
    ),
    legacyTypeCheck: check(
      "accounts_legacy_type_check",
      sql`(${table.legacyCustomerId} is null or ${table.type} = 'customer') and (${table.legacyVendorId} is null or ${table.type} = 'vendor')`,
    ),
  }),
).enableRLS();

function transactionAddressColumns() {
  return {
    billingSnapshot: jsonb("billing_snapshot").$type<import("../organizations/types").AddressFields>(),
    shippingSnapshot: jsonb("shipping_snapshot").$type<import("../organizations/types").AddressFields>(),
    addressSnapshotAt: timestamp("address_snapshot_at"),
    acknowledgedReviews: jsonb("acknowledged_reviews").$type<string[]>(),
  };
}

export const quotes = pgTable("quotes", {
  ...transactionAddressColumns(),
  id: serial("id").primaryKey(),
  quoteNumber: text("quote_number").notNull().unique(),
  /**
   * Nullable in the database from the staged cutover on (ADR-0014): after
   * Unlock new Quotes carry only `customerAccountId`. Until then every Quote
   * has a Customer, and nothing in this release writes null here.
   */
  customerId: integer("customer_id").references(() => customers.id),
  vendorId: integer("vendor_id").references(() => vendors.id),
  // Written only by Sync during Shadow (ADR-0014). The `*_account_type`
  // columns are constants that let the composite foreign keys pin the type.
  customerAccountId: uuid("customer_account_id"),
  customerAccountType: accountTypeEnum("customer_account_type").default("customer").notNull(),
  vendorAccountId: uuid("vendor_account_id"),
  vendorAccountType: accountTypeEnum("vendor_account_type").default("vendor").notNull(),
  status: quoteStatusEnum("status").default("RFQ").notNull(),
  validUntil: timestamp("valid_until"),
  expirationDays: integer("expiration_days"),
  sentAt: timestamp("sent_at"),
  acceptedAt: timestamp("accepted_at"),
  expiredAt: timestamp("expired_at"),
  archivedAt: timestamp("archived_at"),
  subtotal: numeric("subtotal", { precision: 10, scale: 2 }),
  total: numeric("total", { precision: 10, scale: 2 }),
  createdById: text("created_by_id").references(() => users.id),
  convertedToOrderId: integer("converted_to_order_id").references(
    () => orders.id
  ),
  rejectionReason: text("rejection_reason"),
  stripePaymentLinkUrl: text("stripe_payment_link_url"),
  stripePaymentLinkId: text("stripe_payment_link_id"),
  stripePaymentLinkActive: boolean("stripe_payment_link_active"),
  estimatedDeliveryDateStart: timestamp("estimated_delivery_date_start"),
  estimatedDeliveryDateEnd: timestamp("estimated_delivery_date_end"),
  leadTimeBusinessDaysMin: integer("lead_time_business_days_min"),
  leadTimeBusinessDaysMax: integer("lead_time_business_days_max"),
  ndaRequired: boolean("nda_required").default(false).notNull(),
  sourceReceiptNumber: text("source_receipt_number").unique(),
  /** Structured intake contact for system-created quotes (RFQ import); null for manual creates */
  creationMetadata: jsonb("creation_metadata").$type<
    import("~/lib/quotes/creation-metadata").QuoteCreationMetadata | null
  >(),
  isArchived: boolean("is_archived").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  customerAccountFk: foreignKey({
    name: "quotes_customer_account_fk",
    columns: [table.customerAccountId, table.customerAccountType],
    foreignColumns: [accounts.id, accounts.type],
  }),
  vendorAccountFk: foreignKey({
    name: "quotes_vendor_account_fk",
    columns: [table.vendorAccountId, table.vendorAccountType],
    foreignColumns: [accounts.id, accounts.type],
  }),
  customerAccountTypeCheck: check("quotes_customer_account_type_check", sql`${table.customerAccountType} = 'customer'`),
  vendorAccountTypeCheck: check("quotes_vendor_account_type_check", sql`${table.vendorAccountType} = 'vendor'`),
  // Stands in for the NOT NULL `customer_id` had: a Quote always has a
  // Customer, by its old id until Unlock and by its account afterwards.
  customerPresentCheck: check(
    "quotes_customer_present_check",
    sql`${table.customerId} is not null or ${table.customerAccountId} is not null`,
  ),
  customerAccountIdx: index("quotes_customer_account_idx").on(table.customerAccountId),
  vendorAccountIdx: index("quotes_vendor_account_idx").on(table.vendorAccountId),
})).enableRLS();

export const orders = pgTable("orders", {
  ...transactionAddressColumns(),
  addressReviews: jsonb("address_reviews").$type<import("../transaction-addresses").AddressReview[]>(),
  checkoutImportedAt: timestamp("checkout_imported_at"),
  id: serial("id").primaryKey(),
  orderNumber: text("order_number").notNull(),
  customerId: integer("customer_id").references(() => customers.id),
  vendorId: integer("vendor_id").references(() => vendors.id),
  // Written only by Sync during Shadow (ADR-0014).
  customerAccountId: uuid("customer_account_id"),
  customerAccountType: accountTypeEnum("customer_account_type").default("customer").notNull(),
  vendorAccountId: uuid("vendor_account_id"),
  vendorAccountType: accountTypeEnum("vendor_account_type").default("vendor").notNull(),
  quoteId: integer("quote_id"),
  sourceQuoteId: integer("source_quote_id"),
  status: orderStatusEnum("status").default("Pending").notNull(),
  totalPrice: numeric("total_price", { precision: 10, scale: 2 }),
  vendorPay: numeric("vendor_pay", { precision: 10, scale: 2 }),
  /** Customer purchase order number (inbound); distinct from vendor-generated PO PDFs. */
  poNumber: text("po_number"),
  deliveryDate: timestamp("delivery_date"),
  deliveryDateStart: timestamp("delivery_date_start"),
  leadTimeBusinessDaysMin: integer("lead_time_business_days_min"),
  ndaRequired: boolean("nda_required").default(false).notNull(),
  notes: text("notes"),
  leadTime: integer("lead_time"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  customerAccountFk: foreignKey({
    name: "orders_customer_account_fk",
    columns: [table.customerAccountId, table.customerAccountType],
    foreignColumns: [accounts.id, accounts.type],
  }),
  vendorAccountFk: foreignKey({
    name: "orders_vendor_account_fk",
    columns: [table.vendorAccountId, table.vendorAccountType],
    foreignColumns: [accounts.id, accounts.type],
  }),
  customerAccountTypeCheck: check("orders_customer_account_type_check", sql`${table.customerAccountType} = 'customer'`),
  vendorAccountTypeCheck: check("orders_vendor_account_type_check", sql`${table.vendorAccountType} = 'vendor'`),
  customerAccountIdx: index("orders_customer_account_idx").on(table.customerAccountId),
  vendorAccountIdx: index("orders_vendor_account_idx").on(table.vendorAccountId),
})).enableRLS();

// An exclusive hold is separate from assignment. The shop records production start.
export const jobReservations = pgTable("job_reservations", {
  orderId: integer("order_id").primaryKey().references(() => orders.id, { onDelete: "cascade" }),
  id: uuid("id").defaultRandom().notNull(),
  vendorAccountId: uuid("vendor_account_id").notNull().references(() => accounts.id),
  /** Staff acting through the Dev preview. Null when a portal member reserved the job. */
  userId: text("user_id").references(() => users.id),
  /** Supabase identity of the portal member. Portal members have no staff record. */
  portalUserId: text("portal_user_id"),
  seenBy: text("seen_by").array().notNull().default(sql`ARRAY[]::text[]`),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  actorCheck: check("job_reservations_actor_check", sql`num_nonnulls(${table.userId}, ${table.portalUserId}) = 1`),
})).enableRLS();

// Each decision or report stays with the shop even after reassignment.
export const vendorJobUpdates = pgTable("vendor_job_updates", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: integer("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  vendorAccountId: uuid("vendor_account_id").notNull().references(() => accounts.id),
  kind: text("kind", { enum: ["approved", "denied", "delay", "problem", "question"] }).notNull(),
  message: text("message"),
  /** Who sent the report: staff through the Dev preview, or a portal member. Null for staff decisions. */
  userId: text("user_id").references(() => users.id),
  portalUserId: text("portal_user_id"),
  reply: text("reply"),
  repliedAt: timestamp("replied_at"),
  repliedBy: text("replied_by").references(() => users.id),
  seenBy: text("seen_by").array().notNull().default(sql`ARRAY[]::text[]`),
  vendorReadAt: timestamp("vendor_read_at"),
  /** Staff who cleared the notice through the Dev preview, or the portal member who did. */
  vendorReadBy: text("vendor_read_by").references(() => users.id),
  vendorReadByPortalUser: text("vendor_read_by_portal_user"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  actorCheck: check("vendor_job_updates_actor_check", sql`num_nonnulls(${table.userId}, ${table.portalUserId}) <= 1`),
  readerCheck: check("vendor_job_updates_reader_check", sql`num_nonnulls(${table.vendorReadBy}, ${table.vendorReadByPortalUser}) <= 1`),
  shop: index("vendor_job_updates_shop_idx").on(table.vendorAccountId, table.createdAt),
  pending: index("vendor_job_updates_pending_idx").on(table.orderId).where(sql`${table.message} is not null and ${table.repliedAt} is null`),
})).enableRLS();

export const orderTrackingNumbers = pgTable(
  "order_tracking_numbers",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    trackingNumber: text("tracking_number").notNull(),
    carrier: text("carrier"),
    carrierDetails: jsonb("carrier_details").$type<{ name: string }>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    orderIdx: index("order_tracking_numbers_order_idx").on(table.orderId),
    orderTrackingNumberUniqueIdx: uniqueIndex(
      "order_tracking_numbers_order_tracking_number_unique_idx",
    ).on(table.orderId, table.trackingNumber),
  })
).enableRLS();

export const meshConversionStatusEnum = pgEnum("mesh_conversion_status", [
  "pending",
  "queued",
  "in_progress",
  "completed",
  "failed",
  "skipped",
]);

export const parts = pgTable("parts", {
  id: uuid("id").primaryKey().defaultRandom(),
  customerId: integer("customer_id").references(() => customers.id),
  // Written only by Sync during Shadow (ADR-0014).
  customerAccountId: uuid("customer_account_id"),
  customerAccountType: accountTypeEnum("customer_account_type").default("customer").notNull(),
  partName: text("part_name"),
  notes: text("notes"),
  material: text("material"),
  tolerance: text("tolerance"),
  finishing: text("finishing"),
  thumbnailUrl: text("thumbnail_url"),
  partFileUrl: text("part_file_url"), // Original CAD file (STEP, SLDPRT, etc.)
  partMeshUrl: text("part_mesh_url"), // Web-friendly 3D mesh (STL, OBJ, GLTF)
  meshConversionStatus: text("mesh_conversion_status").default("pending"),
  meshConversionError: text("mesh_conversion_error"),
  meshConversionJobId: text("mesh_conversion_job_id"),
  meshConversionStartedAt: timestamp("mesh_conversion_started_at"),
  meshConversionCompletedAt: timestamp("mesh_conversion_completed_at"),
  isArchived: boolean("is_archived").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  customerAccountFk: foreignKey({
    name: "parts_customer_account_fk",
    columns: [table.customerAccountId, table.customerAccountType],
    foreignColumns: [accounts.id, accounts.type],
  }),
  customerAccountTypeCheck: check("parts_customer_account_type_check", sql`${table.customerAccountType} = 'customer'`),
  customerAccountIdx: index("parts_customer_account_idx").on(table.customerAccountId),
})).enableRLS();

export const attachments = pgTable("attachments", {
  id: uuid("id").primaryKey().defaultRandom(),
  s3Bucket: text("s3_bucket").notNull(),
  s3Key: text("s3_key").notNull(),
  fileName: text("file_name").notNull(),
  contentType: text("content_type").notNull(),
  fileSize: integer("file_size"),
  thumbnailS3Key: text("thumbnail_s3_key"), // For PDF/document thumbnails
  source: attachmentSourceEnum("source"), // NULL on pre-migration rows
  documentKind: attachmentDocumentKindEnum("document_kind"), // NULL for non-classified files (drawings, CAD, generic uploads)
  isProtected: boolean("is_protected").default(false).notNull(),
  /** Set for files from the vendor pages: staff through the Dev preview, or a portal member. */
  uploadedBy: text("uploaded_by").references(() => users.id),
  uploadedByPortalUser: text("uploaded_by_portal_user"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  uploaderCheck: check("attachments_uploader_check", sql`num_nonnulls(${table.uploadedBy}, ${table.uploadedByPortalUser}) <= 1`),
})).enableRLS();

export const partDrawings = pgTable(
  "part_drawings",
  {
    partId: uuid("part_id")
      .notNull()
      .references(() => parts.id),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.partId, table.attachmentId] }),
  })
).enableRLS();

export const quotePartDrawings = pgTable(
  "quote_part_drawings",
  {
    quotePartId: uuid("quote_part_id")
      .notNull()
      .references(() => quoteParts.id, { onDelete: "cascade" }),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.quotePartId, table.attachmentId] }),
  })
).enableRLS();

export const partModels = pgTable(
  "part_models",
  {
    partId: uuid("part_id")
      .notNull()
      .references(() => parts.id),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.partId, table.attachmentId] }),
  })
).enableRLS();

export const orderLineItems = pgTable(
  "order_line_items",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    partId: uuid("part_id").references(() => parts.id),
    name: text("name"),
    description: text("description"),
    quantity: integer("quantity").notNull(),
    unitPrice: numeric("unit_price", { precision: 10, scale: 2 }).notNull(),
    notes: text("notes"),
    isArchived: boolean("is_archived").default(false).notNull(),
    archivedAt: timestamp("archived_at"),
    hardDeleteAt: timestamp("hard_delete_at"),
  },
  (table) => ({
    archivePurgeIdx: index("order_line_items_archive_purge_idx").on(
      table.isArchived,
      table.hardDeleteAt,
    ),
  }),
).enableRLS();

export const quoteParts = pgTable(
  "quote_parts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    quoteId: integer("quote_id")
      .notNull()
      .references(() => quotes.id),
    partNumber: text("part_number").notNull(),
    partName: text("part_name").notNull(),
    description: text("description"),
    material: text("material"),
    finish: text("finish"),
    tolerance: text("tolerance"),
    thumbnailUrl: text("thumbnail_url"),
    partFileUrl: text("part_file_url"),
    partMeshUrl: text("part_mesh_url"),
    conversionStatus:
      meshConversionStatusEnum("conversion_status").default("pending"),
    meshConversionError: text("mesh_conversion_error"),
    meshConversionJobId: text("mesh_conversion_job_id"),
    meshConversionStartedAt: timestamp("mesh_conversion_started_at"),
    meshConversionCompletedAt: timestamp("mesh_conversion_completed_at"),
    toolpathPartId: text("toolpath_part_id"),
    toolpathReportUrl: text("toolpath_report_url"),
    toolpathCutConfigId: text("toolpath_cut_config_id"),
    toolpathUploadedAt: timestamp("toolpath_uploaded_at"),
    toolpathUploadError: text("toolpath_upload_error"),
    toolpathUploadStatus: text("toolpath_upload_status"),
    toolpathUploadJobId: text("toolpath_upload_job_id"),
    toolpathQueuedAt: timestamp("toolpath_queued_at"),
    specifications: jsonb("specifications"),
    isArchived: boolean("is_archived").default(false).notNull(),
    archivedAt: timestamp("archived_at"),
    hardDeleteAt: timestamp("hard_delete_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    archivePurgeIdx: index("quote_parts_archive_purge_idx").on(
      table.isArchived,
      table.hardDeleteAt,
    ),
  }),
).enableRLS();

export const quoteLineItems = pgTable(
  "quote_line_items",
  {
    id: serial("id").primaryKey(),
    quoteId: integer("quote_id")
      .notNull()
      .references(() => quotes.id),
    quotePartId: uuid("quote_part_id").references(() => quoteParts.id, {
      onDelete: "set null",
    }),
    name: text("name"),
    quantity: integer("quantity").notNull(),
    unitPrice: numeric("unit_price", { precision: 10, scale: 2 }).notNull(),
    totalPrice: numeric("total_price", { precision: 10, scale: 2 }).notNull(),
    leadTimeDays: integer("lead_time_days"),
    description: text("description"),
    notes: text("notes"),
    sortOrder: integer("sort_order").default(0),
    isArchived: boolean("is_archived").default(false).notNull(),
    archivedAt: timestamp("archived_at"),
    hardDeleteAt: timestamp("hard_delete_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    archivePurgeIdx: index("quote_line_items_archive_purge_idx").on(
      table.isArchived,
      table.hardDeleteAt,
    ),
  }),
).enableRLS();

export const orderAttachments = pgTable(
  "order_attachments",
  {
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.orderId, table.attachmentId] }),
  })
).enableRLS();

export const quoteAttachments = pgTable(
  "quote_attachments",
  {
    quoteId: integer("quote_id")
      .notNull()
      .references(() => quotes.id),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.quoteId, table.attachmentId] }),
  })
).enableRLS();

export const customerAttachments = pgTable(
  "customer_attachments",
  {
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.customerId, table.attachmentId] }),
  })
).enableRLS();

export const vendorAttachments = pgTable(
  "vendor_attachments",
  {
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => vendors.id),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.vendorId, table.attachmentId] }),
  })
).enableRLS();

export const loginAuditLogs = pgTable("login_audit_logs", {
  id: serial("id").primaryKey(),
  // Staff and portal sign-ins use separate identity providers. User IDs are only
  // meaningful together with the source.
  source: text("source", { enum: ["staff", "portal"] }).default("staff").notNull(),
  email: text("email").notNull(),
  userId: text("user_id"),
  ipAddress: text("ip_address").notNull(),
  userAgent: text("user_agent"),
  success: boolean("success").notNull(),
  failureReason: text("failure_reason"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}).enableRLS();

// File responses issued by the portal, separate from staff business events.
export const portalAccessLogs = pgTable("portal_access_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  userId: text("user_id").notNull(),
  source: text("source", { enum: ["staff", "portal"] }).notNull(),
  accountId: uuid("account_id").notNull(),
  orderNumber: text("order_number").notNull(),
  action: text("action", { enum: ["preview", "download", "packet"] }).notNull(),
  fileName: text("file_name"),
  details: jsonb("details").$type<{ id: string; name: string; version?: number }[]>().notNull(),
}, (table) => ({
  timeIdx: index("portal_access_logs_time_idx").on(table.createdAt, table.id),
  orderIdx: index("portal_access_logs_order_idx").on(table.orderNumber, table.createdAt, table.id),
})).enableRLS();

export const notes = pgTable("notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id").notNull(),
  content: text("content").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  isArchived: boolean("is_archived").default(false).notNull(),
}).enableRLS();

export const customerCommunications = pgTable(
  "customer_communications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id),
    method: communicationMethodEnum("method").notNull(),
    note: text("note").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    // No updatedAt in v1 — log entries are append-only.
    // Soft-archive reserved for a later admin cleanup if needed:
    isArchived: boolean("is_archived").default(false).notNull(),
  },
  (table) => ({
    customerIdx: index("customer_communications_customer_idx").on(
      table.customerId,
    ),
    createdAtIdx: index("customer_communications_created_at_idx").on(
      table.createdAt,
    ),
  }),
).enableRLS();

/**
 * Files of an Organization (NDAs, certificates), whichever role it acts in.
 *
 * The attachment foreign key cascades on delete. Today's app deletes an
 * `attachments` row after removing its `customer_attachments` or
 * `vendor_attachments` link and knows nothing about this table, so without the
 * cascade a copied link would make that delete fail (ADR-0014: the previous
 * release must keep working against this schema).
 */
export const organizationAttachments = pgTable(
  "organization_attachments",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.organizationId, table.attachmentId] }),
  }),
).enableRLS();

/** Logged calls, texts and emails with an Organization, optionally one Contact. */
export const organizationCommunications = pgTable(
  "organization_communications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    contactId: uuid("contact_id").references(() => contacts.id),
    method: communicationMethodEnum("method").notNull(),
    note: text("note").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    // Append-only, like `customer_communications`.
    isArchived: boolean("is_archived").default(false).notNull(),
  },
  (table) => ({
    organizationIdx: index("organization_communications_organization_idx").on(
      table.organizationId,
    ),
    createdAtIdx: index("organization_communications_created_at_idx").on(
      table.createdAt,
    ),
  }),
).enableRLS();

// ---------------------------------------------------------------------------
// Staged cutover bookkeeping (ADR-0014). Temporary: dropped in Clean up.
// None of these tables has a foreign key to `customers` or `vendors`, so they
// never block today's app from changing or deleting an old row.
// ---------------------------------------------------------------------------

export const cutoverStageEnum = pgEnum("cutover_stage", [
  "shadow",
  "switch",
  "unlocked",
]);
export type CutoverStage = (typeof cutoverStageEnum.enumValues)[number];

/**
 * The stage of the staged cutover: exactly one row (`id` = 1). Read and
 * written only through `app/lib/organizations/stage.server.ts`, which logs
 * every change. The Clean up migration refuses to run unless it says
 * `unlocked`.
 */
export const cutoverState = pgTable(
  "cutover_state",
  {
    id: integer("id").primaryKey().default(1),
    stage: cutoverStageEnum("stage").notNull(),
    /**
     * For the Switch release, which ships no migration: raised while Unlock
     * runs so every web and worker process holds off. This release never
     * reads or writes it.
     */
    maintenanceGate: boolean("maintenance_gate").default(false).notNull(),
    changedAt: timestamp("changed_at").defaultNow().notNull(),
    /** The staff user who changed the stage; null when a release start recorded it. */
    changedBy: text("changed_by").references(() => users.id),
  },
  (table) => ({
    singleRow: check("cutover_state_single_row_check", sql`${table.id} = 1`),
  }),
).enableRLS();

/**
 * Review list: one mark per old Customer or Vendor an Admin or Dev has
 * reviewed. `resultFingerprint` is the mapping result (Organization type and
 * name, Contact name) the reviewer saw; the mark counts only while the row
 * still maps to that result, so it resets by itself when the result changes.
 */
export const cutoverReviewMarks = pgTable(
  "cutover_review_marks",
  {
    legacyType: accountTypeEnum("legacy_type").notNull(),
    legacyId: integer("legacy_id").notNull(),
    resultFingerprint: text("result_fingerprint").notNull(),
    reviewedBy: text("reviewed_by")
      .notNull()
      .references(() => users.id),
    reviewedAt: timestamp("reviewed_at").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.legacyType, table.legacyId] }),
  }),
).enableRLS();

export const plannedMergeStatusEnum = pgEnum("planned_merge_status", [
  "planned",
  "applied",
  "held_back",
]);
export type PlannedMergeStatus =
  (typeof plannedMergeStatusEnum.enumValues)[number];

/**
 * Groups list: old Customers and Vendors an Admin or Dev plans to group
 * as one Organization. Nothing is merged until Unlock applies the
 * plan with the ordinary merge code; a plan whose members changed since
 * approval is held back instead.
 */
export const plannedMerges = pgTable(
  "planned_merges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    status: plannedMergeStatusEnum("status").default("planned").notNull(),
    /** Which side's fields survive (name, terms, addresses, primary Contact). Shape is owned by the groups list. */
    fieldChoices: jsonb("field_choices")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    note: text("note"),
    createdBy: text("created_by").references(() => users.id),
    /** Null until a person approves the group. */
    approvedBy: text("approved_by").references(() => users.id),
    approvedAt: timestamp("approved_at"),
    /** Set by Unlock when the plan is applied. */
    appliedAt: timestamp("applied_at"),
    /** Why Unlock held the plan back, in words. */
    statusDetail: text("status_detail"),
    /** What Unlock did: the resulting Organization and what moved. */
    result: jsonb("result").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    statusIdx: index("planned_merges_status_idx").on(table.status),
  }),
).enableRLS();

/**
 * The old rows in a planned merge. A Customer and a Vendor can be the same
 * company, so a member is (`legacyType`, `legacyId`); Unlock resolves it
 * through the account that carries that legacy id. An old row belongs to at
 * most one planned merge.
 */
export const plannedMergeMembers = pgTable(
  "planned_merge_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    plannedMergeId: uuid("planned_merge_id")
      .notNull()
      .references(() => plannedMerges.id, { onDelete: "cascade" }),
    legacyType: accountTypeEnum("legacy_type").notNull(),
    legacyId: integer("legacy_id").notNull(),
    isSurvivor: boolean("is_survivor").default(false).notNull(),
    /**
     * The member's record as it was when the plan was approved (null until
     * then). Unlock compares it with the record then; any difference holds
     * the plan back.
     */
    approvedFingerprint: text("approved_fingerprint"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    legacyIdx: uniqueIndex("planned_merge_members_legacy_idx").on(
      table.legacyType,
      table.legacyId,
    ),
    plannedMergeIdx: index("planned_merge_members_planned_merge_idx").on(
      table.plannedMergeId,
    ),
    oneSurvivorIdx: uniqueIndex("planned_merge_members_one_survivor_idx")
      .on(table.plannedMergeId)
      .where(sql`${table.isSurvivor} = true`),
  }),
).enableRLS();

export const featureFlags = pgTable("feature_flags", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  description: text("description"),
  enabled: boolean("enabled").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  updatedBy: text("updated_by"),
}).enableRLS();

export const rfqImportLedger = pgTable(
  "rfq_import_ledger",
  {
    id: serial("id").primaryKey(),
    receiptNumber: text("receipt_number").unique(),
    sessionId: uuid("session_id").notNull(),
    receiptKey: text("receipt_key").notNull(),
    quoteId: integer("quote_id").references(() => quotes.id),
    status: rfqImportStatusEnum("status").default("pending").notNull(),
    attemptCount: integer("attempt_count").default(0).notNull(),
    processingStartedAt: timestamp("processing_started_at"),
    firstFailureAt: timestamp("first_failure_at"),
    lastFailureAt: timestamp("last_failure_at"),
    nextAttemptAt: timestamp("next_attempt_at"),
    errorClassification: text("error_classification"),
    errorDetail: text("error_detail"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    receiptKeyIdx: uniqueIndex("rfq_import_ledger_receipt_key_idx").on(
      table.receiptKey,
    ),
    dueIdx: index("rfq_import_ledger_due_idx")
      .on(table.nextAttemptAt)
      .where(sql`${table.status} = 'retry_scheduled'`),
    processingIdx: index("rfq_import_ledger_processing_idx")
      .on(table.processingStartedAt)
      .where(sql`${table.status} = 'processing'`),
    quoteIdx: index("rfq_import_ledger_quote_idx").on(table.quoteId),
  }),
).enableRLS();

export const actionItems = pgTable(
  "action_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: actionItemTypeEnum("type").notNull(),
    status: actionItemStatusEnum("status").default("active").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    seenBy: text("seen_by").array().notNull().default(sql`ARRAY[]::text[]`),
    isArchived: boolean("is_archived").default(false).notNull(),
    resolvedAt: timestamp("resolved_at"),
    resolvedBy: text("resolved_by").references(() => users.id),
    resolution: text("resolution"),
    deletedAt: timestamp("deleted_at"),
    deletedBy: text("deleted_by").references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    activeIdx: index("action_items_active_idx")
      .on(table.createdAt)
      .where(sql`${table.status} = 'active' and ${table.isArchived} = false`),
    entityIdx: index("action_items_entity_idx").on(
      table.entityType,
      table.entityId,
    ),
    activeFailureUniqueIdx: uniqueIndex("action_items_active_failure_unique_idx")
      .on(table.type, table.entityType, table.entityId)
      .where(
        sql`${table.type} = 'rfq_import_failure' and ${table.isArchived} = false`,
      ),
  }),
).enableRLS();

export const eventCategoryEnum = pgEnum("event_category", [
  "status",
  "document",
  "financial",
  "communication",
  "system",
  "quality",
  "manufacturing",
]);

export const eventLogs = pgTable(
  "event_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    // Polymorphic association
    entityType: text("entity_type").notNull(), // 'order', 'customer', 'vendor', 'part', 'quote'
    entityId: text("entity_id").notNull(),

    // Event details
    eventType: text("event_type").notNull(),
    eventCategory: eventCategoryEnum("event_category").notNull(),

    // Event data
    title: text("title").notNull(),
    description: text("description"),
    metadata: jsonb("metadata"), // Additional structured data

    // User tracking
    userId: text("user_id").references(() => users.id),
    /** Supabase identity of a portal member. Never set together with a staff user. */
    portalUserId: text("portal_user_id"),
    userEmail: text("user_email"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),

    // Dismissal tracking
    isDismissed: boolean("is_dismissed").notNull().default(false),
    dismissedAt: timestamp("dismissed_at"),
    dismissedBy: text("dismissed_by"),

    // Timestamps
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    entityIdx: index("event_logs_entity_idx").on(
      table.entityType,
      table.entityId
    ),
    timestampIdx: index("event_logs_timestamp_idx").on(table.createdAt),
    categoryIdx: index("event_logs_category_idx").on(table.eventCategory),
    actorCheck: check("event_logs_actor_check", sql`num_nonnulls(${table.userId}, ${table.portalUserId}) <= 1`),
  })
).enableRLS();

// CAD File Version tracking for quote parts and regular parts
export const cadFileVersions = pgTable(
  "cad_file_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    // Polymorphic reference (quote part or regular part)
    entityType: text("entity_type").notNull(), // "quote_part" or "part"
    entityId: uuid("entity_id").notNull(), // quotePartId or partId

    // Version info
    version: integer("version").notNull(),
    isCurrentVersion: boolean("is_current_version").default(false).notNull(),

    // File info (CAD file only - mesh is stored on parent entity)
    s3Key: text("s3_key").notNull(),
    fileName: text("file_name").notNull(),
    fileSize: integer("file_size"),
    contentType: text("content_type"),

    // Audit trail
    uploadedBy: text("uploaded_by").references(() => users.id),
    uploadedByEmail: text("uploaded_by_email"), // Denormalized for audit
    notes: text("notes"), // Optional revision notes

    // Timestamps
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    entityIdx: index("cad_versions_entity_idx").on(
      table.entityType,
      table.entityId
    ),
    currentIdx: index("cad_versions_current_idx").on(
      table.entityType,
      table.entityId,
      table.isCurrentVersion
    ),
    versionIdx: index("cad_versions_version_idx").on(
      table.entityType,
      table.entityId,
      table.version
    ),
  })
).enableRLS();

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Customer = typeof customers.$inferSelect;
export type NewCustomer = typeof customers.$inferInsert;
export type CustomerEmailAlias = typeof customerEmailAliases.$inferSelect;
export type Vendor = typeof vendors.$inferSelect;
export type NewVendor = typeof vendors.$inferInsert;
export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;
export type Contact = typeof contacts.$inferSelect;
export type NewContact = typeof contacts.$inferInsert;
export type OrganizationContact = typeof organizationContacts.$inferSelect;
export type ContactEmailAlias = typeof contactEmailAliases.$inferSelect;
export type Address = typeof addresses.$inferSelect;
export type NewAddress = typeof addresses.$inferInsert;
export type Account = typeof accounts.$inferSelect;
export type NewAccount = typeof accounts.$inferInsert;
export type OrganizationAttachment = typeof organizationAttachments.$inferSelect;
export type OrganizationCommunication = typeof organizationCommunications.$inferSelect;
export type NewOrganizationCommunication = typeof organizationCommunications.$inferInsert;
export type CutoverState = typeof cutoverState.$inferSelect;
export type CutoverReviewMark = typeof cutoverReviewMarks.$inferSelect;
export type PlannedMerge = typeof plannedMerges.$inferSelect;
export type NewPlannedMerge = typeof plannedMerges.$inferInsert;
export type PlannedMergeMember = typeof plannedMergeMembers.$inferSelect;
export type NewPlannedMergeMember = typeof plannedMergeMembers.$inferInsert;
export type Quote = typeof quotes.$inferSelect;
export type NewQuote = typeof quotes.$inferInsert;
export type Order = typeof orders.$inferSelect;
export type NewOrder = typeof orders.$inferInsert;
export type RfqImportLedger = typeof rfqImportLedger.$inferSelect;
export type NewRfqImportLedger = typeof rfqImportLedger.$inferInsert;
export type ActionItem = typeof actionItems.$inferSelect;
export type NewActionItem = typeof actionItems.$inferInsert;
export type OrderTrackingNumber = typeof orderTrackingNumbers.$inferSelect;
export type NewOrderTrackingNumber = typeof orderTrackingNumbers.$inferInsert;
export type Part = typeof parts.$inferSelect;
export type NewPart = typeof parts.$inferInsert;
export type Attachment = typeof attachments.$inferSelect;
export type NewAttachment = typeof attachments.$inferInsert;
export type AttachmentSource = (typeof attachmentSourceEnum.enumValues)[number];
export type AttachmentDocumentKind = (typeof attachmentDocumentKindEnum.enumValues)[number];
export type PartDrawing = typeof partDrawings.$inferSelect;
export type NewPartDrawing = typeof partDrawings.$inferInsert;
export type QuotePartDrawing = typeof quotePartDrawings.$inferSelect;
export type NewQuotePartDrawing = typeof quotePartDrawings.$inferInsert;
export type PartModel = typeof partModels.$inferSelect;
export type NewPartModel = typeof partModels.$inferInsert;
export type OrderLineItem = typeof orderLineItems.$inferSelect;
export type NewOrderLineItem = typeof orderLineItems.$inferInsert;
export type QuotePart = typeof quoteParts.$inferSelect;
export type NewQuotePart = typeof quoteParts.$inferInsert;
export type QuoteLineItem = typeof quoteLineItems.$inferSelect;
export type NewQuoteLineItem = typeof quoteLineItems.$inferInsert;
export type OrderAttachment = typeof orderAttachments.$inferSelect;
export type NewOrderAttachment = typeof orderAttachments.$inferInsert;
export type QuoteAttachment = typeof quoteAttachments.$inferSelect;
export type NewQuoteAttachment = typeof quoteAttachments.$inferInsert;
export type CustomerAttachment = typeof customerAttachments.$inferSelect;
export type NewCustomerAttachment = typeof customerAttachments.$inferInsert;
export type VendorAttachment = typeof vendorAttachments.$inferSelect;
export type NewVendorAttachment = typeof vendorAttachments.$inferInsert;
export type LoginAuditLog = typeof loginAuditLogs.$inferSelect;
export type NewLoginAuditLog = typeof loginAuditLogs.$inferInsert;
export type Note = typeof notes.$inferSelect;
export type NewNote = typeof notes.$inferInsert;
export type CustomerCommunication = typeof customerCommunications.$inferSelect;
export type NewCustomerCommunication =
  typeof customerCommunications.$inferInsert;
export type FeatureFlag = typeof featureFlags.$inferSelect;
export type NewFeatureFlag = typeof featureFlags.$inferInsert;
export type EventLog = typeof eventLogs.$inferSelect;
export type NewEventLog = typeof eventLogs.$inferInsert;

// Quote Pricing Calculator Schema
export const quotePriceCalculations = pgTable(
  "quote_price_calculations",
  {
    id: serial("id").primaryKey(),
    quoteId: integer("quote_id")
      .notNull()
      .references(() => quotes.id),
    quoteLineItemId: integer("quote_line_item_id"),
    quotePartId: uuid("quote_part_id").references(() => quoteParts.id, {
      onDelete: "cascade",
    }),

    // Base inputs
    toolpathGrandTotal: numeric("toolpath_grand_total", {
      precision: 10,
      scale: 2,
    }).notNull(),

    // Lead time
    leadTimeOption: text("lead_time_option").notNull(), // "3-5 Days", "5-7 Days", "7-12 Days"
    leadTimeMultiplier: numeric("lead_time_multiplier", {
      precision: 4,
      scale: 2,
    }).notNull(),

    // Thread costs
    smallThreadCount: integer("small_thread_count").default(0).notNull(),
    smallThreadRate: numeric("small_thread_rate", { precision: 6, scale: 2 })
      .default("0.90")
      .notNull(),
    mediumThreadCount: integer("medium_thread_count").default(0).notNull(),
    mediumThreadRate: numeric("medium_thread_rate", { precision: 6, scale: 2 })
      .default("0.75")
      .notNull(),
    largeThreadCount: integer("large_thread_count").default(0).notNull(),
    largeThreadRate: numeric("large_thread_rate", { precision: 6, scale: 2 })
      .default("1.10")
      .notNull(),
    totalThreadCost: numeric("total_thread_cost", {
      precision: 10,
      scale: 2,
    }).notNull(),

    // Multipliers
    complexityMultiplier: numeric("complexity_multiplier", {
      precision: 4,
      scale: 2,
    }).notNull(),
    toleranceMultiplier: numeric("tolerance_multiplier", {
      precision: 4,
      scale: 2,
    }).notNull(),

    // Optional tooling
    toolingCost: numeric("tooling_cost", { precision: 10, scale: 2 }),
    toolingMarkup: numeric("tooling_markup", { precision: 10, scale: 2 }),

    // Calculated prices
    basePrice: numeric("base_price", { precision: 10, scale: 2 }).notNull(),
    adjustedPrice: numeric("adjusted_price", {
      precision: 10,
      scale: 2,
    }).notNull(),
    finalPrice: numeric("final_price", { precision: 10, scale: 2 }).notNull(),

    // Metadata
    notes: text("notes"),
    calculatedBy: text("calculated_by").references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    lineItemFk: foreignKey({
      columns: [table.quoteLineItemId],
      foreignColumns: [quoteLineItems.id],
      name: "quote_calc_line_item_fk",
    }).onDelete("cascade"),
  })
).enableRLS();

export const quotePriceCalculationTemplates = pgTable(
  "quote_price_calculation_templates",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),

    // Default values
    leadTimeOption: text("lead_time_option"),
    smallThreadCount: integer("small_thread_count"),
    mediumThreadCount: integer("medium_thread_count"),
    largeThreadCount: integer("large_thread_count"),
    complexityMultiplier: numeric("complexity_multiplier", {
      precision: 4,
      scale: 2,
    }),
    toleranceMultiplier: numeric("tolerance_multiplier", {
      precision: 4,
      scale: 2,
    }),

    // Metadata
    isGlobal: boolean("is_global").default(false).notNull(),
    createdBy: text("created_by").references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  }
).enableRLS();

// Developer Settings for storing key-value configuration (e.g., banana model URLs)
export const developerSettings = pgTable("developer_settings", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: text("value"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  updatedBy: text("updated_by"),
}).enableRLS();

export const emailSettings = pgTable("email_settings", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: text("value"),
  kind: emailSettingKindEnum("kind").default("operational").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  updatedBy: text("updated_by"),
}).enableRLS();

export const emailIdentities = pgTable("email_identities", {
  id: serial("id").primaryKey(),
  fromEmail: text("from_email").notNull(),
  fromDisplayName: text("from_display_name"),
  replyToEmail: text("reply_to_email"),
  isDefault: boolean("is_default").default(false).notNull(),
  isArchived: boolean("is_archived").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  updatedBy: text("updated_by"),
}).enableRLS();

export const emailTemplates = pgTable("email_templates", {
  id: serial("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  /** React-email layout key in code (e.g. styled-quote); not the same as DB slug */
  layoutSlug: text("layout_slug").notNull().default("styled-quote"),
  /** Optional app context key (e.g. quote_send); unique when not null */
  contextKey: text("context_key").unique(),
  emailIdentityId: integer("email_identity_id").references(() => emailIdentities.id).notNull(),
  subjectTemplate: text("subject_template").notNull(),
  /** Merge-token string resolved to the primary To address at send time */
  toTemplate: text("to_template").notNull().default("{{customerEmail}}"),
  bodyCopy: jsonb("body_copy").notNull(),
  /** Classified document kinds that must be included when sending; empty = none required */
  requiredAttachmentDocumentKinds: jsonb("required_attachment_document_kinds")
    .$type<AttachmentDocumentKind[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  isArchived: boolean("is_archived").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  updatedBy: text("updated_by"),
}).enableRLS();

export const sentEmails = pgTable(
  "sent_emails",
  {
    id: serial("id").primaryKey(),
    /** Populated for quote sends; optional for other entity types */
    quoteId: integer("quote_id").references(() => quotes.id),

    /** Matches email_templates.context_key — used for worker afterSent dispatch */
    contextKey: text("context_key").notNull(),
    entityType: sentEmailEntityTypeEnum("entity_type").notNull(),
    entityId: text("entity_id").notNull(),

    // Client-generated UUID per modal open — prevents double-submit
    idempotencyKey: text("idempotency_key").notNull().unique(),

    // Envelope
    fromEmail: text("from_email").notNull(),   // resolved at enqueue, stored for audit
    fromDisplayName: text("from_display_name"),
    subject: text("subject").notNull(),
    toAddresses: text("to_addresses").array().notNull(),
    ccAddresses: text("cc_addresses").array(),
    replyTo: text("reply_to"),
    recipientOverride: text("recipient_override"),

    // Body (both stored; HTML is sanitized before insert)
    htmlBody: text("html_body").notNull(),
    textBody: text("text_body"),               // rendered via @react-email/render plainText:true

    // Delivery state machine
    status: sentEmailStatusEnum("status").default("queued").notNull(),
    providerMessageId: text("provider_message_id"),
    errorMessage: text("error_message"),
    /** Set when worker confirms provider delivery */
    sentAt: timestamp("sent_at"),

    // Sender provenance — proper FK columns, not JSONB
    source: sentEmailSourceEnum("source").notNull(),
    sentByUserId: text("sent_by_user_id").references(() => users.id),
    sentByUserEmail: text("sent_by_user_email"), // denormalized for audit

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),

    approvedByUserId: text("approved_by_user_id").references(() => users.id),
    approvedAt: timestamp("approved_at"),
    rejectedByUserId: text("rejected_by_user_id").references(() => users.id),
    rejectedAt: timestamp("rejected_at"),
  },
  (table) => ({
    quoteIdx: index("sent_emails_quote_idx").on(table.quoteId),
    statusIdx: index("sent_emails_status_idx").on(table.status),
    entityIdx: index("sent_emails_entity_idx").on(
      table.entityType,
      table.entityId,
    ),
    contextIdx: index("sent_emails_context_idx").on(table.contextKey),
  })
).enableRLS();

export const sentEmailAttachments = pgTable(
  "sent_email_attachments",
  {
    sentEmailId: integer("sent_email_id")
      .references(() => sentEmails.id)
      .notNull(),
    attachmentId: uuid("attachment_id")
      .references(() => attachments.id)
      .notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.sentEmailId, table.attachmentId] }),
    sentEmailIdx: index("sent_email_attachments_email_idx").on(table.sentEmailId),
  })
).enableRLS();

export type SentEmail = typeof sentEmails.$inferSelect;
export type NewSentEmail = typeof sentEmails.$inferInsert;
export type SentEmailEntityType =
  (typeof sentEmailEntityTypeEnum.enumValues)[number];

export type EmailSetting = typeof emailSettings.$inferSelect;
export type NewEmailSetting = typeof emailSettings.$inferInsert;

export type EmailIdentity = typeof emailIdentities.$inferSelect;
export type NewEmailIdentity = typeof emailIdentities.$inferInsert;

export type EmailTemplate = typeof emailTemplates.$inferSelect;
export type NewEmailTemplate = typeof emailTemplates.$inferInsert;

export type QuotePriceCalculation = typeof quotePriceCalculations.$inferSelect;
export type NewQuotePriceCalculation =
  typeof quotePriceCalculations.$inferInsert;
export type QuotePriceCalculationTemplate =
  typeof quotePriceCalculationTemplates.$inferSelect;
export type NewQuotePriceCalculationTemplate =
  typeof quotePriceCalculationTemplates.$inferInsert;
export type CadFileVersion = typeof cadFileVersions.$inferSelect;
export type NewCadFileVersion = typeof cadFileVersions.$inferInsert;
export type DeveloperSetting = typeof developerSettings.$inferSelect;
export type NewDeveloperSetting = typeof developerSettings.$inferInsert;

// No staff-facing RLS policy. Never include these payloads in Events.
export const switchAudit = pgTable("switch_audit", {
  id: serial("id").primaryKey(),
  actor: text("actor").notNull(),
  accountId: uuid("account_id").notNull(),
  operation: text("operation").notNull(),
  request: jsonb("request").notNull(),
  before: jsonb("before").notNull(),
  after: jsonb("after").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}).enableRLS();

export const vendorFeedbackReasonEnum = pgEnum("vendor_feedback_reason", [
  "pay_too_low", "lead_time_too_short", "too_busy", "cannot_make", "drawing_or_file_problem", "other",
]);
export const vendorFeedbackSourceEnum = pgEnum("vendor_feedback_source", ["staff", "vendor"]);

export const vendorJobFeedback = pgTable("vendor_job_feedback", {
  id: serial("id").primaryKey(),
  vendorAccountId: uuid("vendor_account_id").notNull(),
  vendorAccountType: accountTypeEnum("vendor_account_type").default("vendor").notNull(),
  orderId: integer("order_id").notNull().references(() => orders.id),
  reasons: vendorFeedbackReasonEnum("reasons").array().notNull().default([]),
  comment: text("comment"),
  targetPay: numeric("target_pay", { precision: 10, scale: 2 }),
  targetLeadTime: integer("target_lead_time"),
  notInterested: boolean("not_interested").notNull(),
  vendorPay: numeric("vendor_pay", { precision: 10, scale: 2 }),
  deliveryDate: timestamp("delivery_date"),
  leadTime: integer("lead_time"),
  submittedBy: text("submitted_by").notNull(),
  source: vendorFeedbackSourceEnum("source").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  vendorAccountFk: foreignKey({
    name: "vendor_job_feedback_vendor_account_fk",
    columns: [table.vendorAccountId, table.vendorAccountType],
    foreignColumns: [accounts.id, accounts.type],
  }),
  vendorAccountTypeCheck: check("vendor_job_feedback_vendor_account_type_check", sql`${table.vendorAccountType} = 'vendor'`),
  payCheck: check("vendor_job_feedback_target_pay_check", sql`${table.targetPay} > 0`),
  daysCheck: check("vendor_job_feedback_target_lead_time_check", sql`${table.targetLeadTime} > 0`),
  historyIdx: index("vendor_job_feedback_history_idx").on(table.vendorAccountId, table.orderId, table.id),
  orderIdx: index("vendor_job_feedback_order_idx").on(table.orderId),
})).enableRLS();

// ---------------------------------------------------------------------------
// Portal access. A portal user is a Supabase identity, never a `users` row.
// ---------------------------------------------------------------------------

/** One person's access to one Account. A new grant after revocation is a new row. */
export const portalMemberships = pgTable("portal_memberships", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Supabase auth.users.id. Portal users have no staff record to reference. */
  userId: text("user_id").notNull(),
  accountId: uuid("account_id").notNull().references(() => accounts.id),
  /** The verified email that accepted the invitation. */
  email: text("email").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  revokedAt: timestamp("revoked_at"),
}, (table) => ({
  activeIdx: uniqueIndex("portal_memberships_active_idx")
    .on(table.userId, table.accountId)
    .where(sql`${table.revokedAt} is null`),
  accountIdx: index("portal_memberships_account_idx").on(table.accountId),
})).enableRLS();

/** Holds only a hash of the emailed token. At most one open invitation per person and Account. */
export const portalInvitations = pgTable("portal_invitations", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id").notNull().references(() => accounts.id),
  email: text("email").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  /** When the email provider accepted the message. */
  sentAt: timestamp("sent_at"),
  acceptedAt: timestamp("accepted_at"),
  canceledAt: timestamp("canceled_at"),
}, (table) => ({
  openIdx: uniqueIndex("portal_invitations_open_idx")
    .on(table.accountId, table.email)
    .where(sql`${table.acceptedAt} is null and ${table.canceledAt} is null`),
})).enableRLS();

/** Who changed portal access, when and what changed. Never store tokens here. */
export const portalAccessChanges = pgTable("portal_access_changes", {
  id: uuid("id").primaryKey().defaultRandom(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  accountId: uuid("account_id").notNull().references(() => accounts.id),
  action: text("action", {
    enum: ["invited", "reissued", "canceled", "accepted", "revoked", "suspended", "restored"],
  }).notNull(),
  /** A staff user, or the portal user who accepted. */
  actorId: text("actor_id").notNull(),
  actorEmail: text("actor_email").notNull(),
  /** The person whose access changed. Null when the whole Account changed. */
  email: text("email"),
  /** Unfinished work when access was removed. */
  openOrders: text("open_orders").array(),
}, (table) => ({
  accountIdx: index("portal_access_changes_account_idx").on(table.accountId, table.createdAt),
})).enableRLS();

// ---------------------------------------------------------------------------
// Restricted portal role (docs/portal-database.md). Keep this section last.
//
// withPortalDatabase switches to this role and sets the two settings below for
// one transaction. Every view and policy requires a live shop: a current
// membership of a vendor Account that is not suspended or archived, in an
// Organization that is not archived. Missing context matches no row.
//
// The views run as their owner, so each repeats that check and names its rows.
// They also require this role, in case another role is ever granted them.
//
// PostgreSQL rejects policies that refer to each other in a circle. Policies
// may only query views and tables declared above them here. Read policies use
// IN with a self-contained subquery, which runs once per statement. EXISTS
// would run for every row.
// ---------------------------------------------------------------------------

export const portalRole = pgRole("subtract_portal", { inherit: false });

const portalUser = sql`nullif(current_setting('app.portal_user_id', true), '')`;
const portalAccount = sql`nullif(current_setting('app.portal_account_id', true), '')::uuid`;

const fromLiveShop = sql`from ${accounts}
  inner join ${organizations} on ${organizations.id} = ${accounts.organizationId}
  inner join ${portalMemberships} on ${portalMemberships.accountId} = ${accounts.id}
  where current_user = 'subtract_portal'
    and ${accounts.id} = ${portalAccount} and ${portalMemberships.userId} = ${portalUser}
    and ${portalMemberships.revokedAt} is null and ${accounts.type} = 'vendor'
    and not ${accounts.isArchived} and ${accounts.portalSuspendedAt} is null and not ${organizations.isArchived}`;

/** The acting shop, or no row at all. */
export const portalShop = pgView("portal_shop", {
  accountId: uuid("account_id").notNull(),
  organizationId: uuid("organization_id").notNull(),
}).as(sql`select ${accounts.id} as account_id, ${accounts.organizationId} as organization_id ${fromLiveShop}`);

/** Held jobs. Tells a shop that a job is held, never by whom. */
export const portalJobHolds = pgView("portal_job_holds", {
  orderId: integer("order_id").notNull(),
  isOwn: boolean("is_own").notNull(),
}).as(sql`select ${jobReservations.orderId} as order_id, ${jobReservations.vendorAccountId} = ${portalAccount} as is_own
  from ${jobReservations} where exists (select 1 ${fromLiveShop})`);

/** Names the job on a shop's own notices, even once the job is out of its reach. */
export const portalNoticeOrders = pgView("portal_notice_orders", {
  orderId: integer("order_id").notNull(),
  orderNumber: text("order_number").notNull(),
}).as(sql`select distinct ${orders.id} as order_id, ${orders.orderNumber} as order_number
  from ${orders} inner join ${vendorJobUpdates} on ${vendorJobUpdates.orderId} = ${orders.id}
  where ${vendorJobUpdates.vendorAccountId} = ${portalAccount} and exists (select 1 ${fromLiveShop})`);

/** Where to ship. Only for the shop's own jobs in inspection. */
export const portalShipments = pgView("portal_shipments", {
  orderId: integer("order_id").notNull(),
  orderNumber: text("order_number").notNull(),
  customerAccountId: uuid("customer_account_id"),
  addressSnapshotAt: timestamp("address_snapshot_at"),
  shippingSnapshot: jsonb("shipping_snapshot").$type<(typeof orders.$inferSelect)["shippingSnapshot"]>(),
}).as(sql`select ${orders.id} as order_id, ${orders.orderNumber} as order_number, ${orders.customerAccountId} as customer_account_id,
    ${orders.addressSnapshotAt} as address_snapshot_at, ${orders.shippingSnapshot} as shipping_snapshot
  from ${orders}
  where ${orders.vendorAccountId} = ${portalAccount} and ${orders.status} = 'In_Inspection' and exists (select 1 ${fromLiveShop})`);

const boardPost = sql.raw("'posted_to_job_board'");
const boardEvents = sql`${boardPost}, 'job_board_marked_as_sent'`;

/**
 * When a visible job last changed hands, status or posting. Decides which proof
 * and extras still count, without the staff's metadata on those events. Its
 * job rule repeats portal_orders_read, which does not apply to views.
 */
export const portalOrderChanges = pgView("portal_order_changes", {
  entityId: text("entity_id").notNull(),
  eventType: text("event_type").notNull(),
  createdAt: timestamp("created_at").notNull(),
}).as(sql`select ${eventLogs.entityId} as entity_id, ${eventLogs.eventType} as event_type, ${eventLogs.createdAt} as created_at
  from ${eventLogs} inner join ${orders}
    on ${orders.id} = case when ${eventLogs.entityId} ~ '^[0-9]{1,9}$' then ${eventLogs.entityId}::integer end
  where ${eventLogs.entityType} = 'order' and ${eventLogs.eventType} in ('status_change', 'vendor_assigned', ${boardEvents})
    and ((${orders.vendorAccountId} = ${portalAccount} and ${orders.status} <> 'Archived')
      or (${orders.status} = 'Waiting_For_Shop_Selection' and ${orders.vendorAccountId} is null and ${orders.vendorId} is null
        and not exists (select 1 from ${jobReservations}
          where ${jobReservations.orderId} = ${orders.id} and ${jobReservations.vendorAccountId} <> ${portalAccount})))
    and exists (select 1 ${fromLiveShop})`);

/**
 * Files this person added in this transaction, with the event each may be
 * recorded under. created_at defaults to the transaction's start and the insert
 * policy pins it, so an earlier file, whoever added it, never appears.
 */
export const portalNewUploads = pgView("portal_new_uploads", {
  attachmentId: uuid("attachment_id").notNull(),
  eventType: text("event_type").notNull(),
}).as(sql`select ${attachments.id} as attachment_id,
    case when ${attachments.documentKind} = 'packing_slip' then 'vendor_packing_slip' else 'vendor_document_uploaded' end as event_type
  from ${attachments}
  where ${attachments.uploadedByPortalUser} = ${portalUser} and ${attachments.createdAt} = localtimestamp
    and exists (select 1 ${fromLiveShop})`);

const liveShop = sql`exists (select 1 from ${portalShop})`;

export const portalAccountsRead = pgPolicy("portal_accounts_read", {
  for: "select",
  to: portalRole,
  using: sql`${accounts.id} in (select ${portalShop.accountId} from ${portalShop})`,
}).link(accounts);

export const portalOrganizationsRead = pgPolicy("portal_organizations_read", {
  for: "select",
  to: portalRole,
  using: sql`${organizations.id} in (select ${portalShop.organizationId} from ${portalShop})`,
}).link(organizations);

const openOrder = sql`${orders.status} = 'Waiting_For_Shop_Selection' and ${orders.vendorAccountId} is null and ${orders.vendorId} is null`;
const availableOrder = sql`${openOrder} and not exists (select 1 from ${portalJobHolds} where ${portalJobHolds.orderId} = ${orders.id} and not ${portalJobHolds.isOwn})`;
const currentOrder = sql`${orders.vendorAccountId} = ${portalAccount} and ${orders.status} in ('Pending', 'Waiting_For_Shop_Selection', 'In_Production', 'In_Inspection')`;

export const portalOrdersRead = pgPolicy("portal_orders_read", {
  for: "select",
  to: portalRole,
  using: sql`${liveShop} and ((${orders.vendorAccountId} = ${portalAccount} and ${orders.status} <> 'Archived') or (${availableOrder}))`,
}).link(orders);

// Shops lock open jobs before Dibs and feedback, but can only change their own.
export const portalOrdersUpdate = pgPolicy("portal_orders_update", {
  for: "update",
  to: portalRole,
  using: sql`${liveShop} and ((${currentOrder}) or (${availableOrder}))`,
  withCheck: sql`${orders.vendorAccountId} = ${portalAccount} and ${orders.status} in ('In_Production', 'In_Inspection', 'Shipped')`,
}).link(orders);

const isCurrentOrder = (orderId: AnyPgColumn) =>
  sql`exists (select 1 from ${orders} where ${orders.id} = ${orderId} and ${currentOrder})`;
const isOpenOrder = (orderId: AnyPgColumn) =>
  sql`exists (select 1 from ${orders} where ${orders.id} = ${orderId} and ${openOrder})`;

export const portalLinesRead = pgPolicy("portal_order_line_items_read", {
  for: "select",
  to: portalRole,
  using: sql`not ${orderLineItems.isArchived} and ${orderLineItems.orderId} in (select ${orders.id} from ${orders})`,
}).link(orderLineItems);

export const portalPartsRead = pgPolicy("portal_parts_read", {
  for: "select",
  to: portalRole,
  using: sql`not ${parts.isArchived} and ${parts.id} in (select ${orderLineItems.partId} from ${orderLineItems})`,
}).link(parts);

export const portalCadRead = pgPolicy("portal_cad_file_versions_read", {
  for: "select",
  to: portalRole,
  using: sql`${cadFileVersions.entityType} = 'part' and ${cadFileVersions.isCurrentVersion}
    and ${cadFileVersions.entityId} in (select ${parts.id} from ${parts})`,
}).link(cadFileVersions);

export const portalDrawingsRead = pgPolicy("portal_part_drawings_read", {
  for: "select",
  to: portalRole,
  using: sql`${partDrawings.partId} in (select ${parts.id} from ${parts})`,
}).link(partDrawings);

const eventOrder = sql`${eventLogs.entityType} = 'order' and ${eventLogs.entityId} in (select ${orders.id}::text from ${orders})`;

// Event metadata names other shops and staff records. Show only what the portal
// reads: this shop's documents and each job's latest board post, unless it was
// replaced by one marked as sent. portal_order_changes covers the rest.
export const portalEventsRead = pgPolicy("portal_event_logs_read", {
  for: "select",
  to: portalRole,
  using: sql`${eventOrder} and (
    (${eventLogs.eventType} in ('pdf_generated', 'vendor_packing_slip', 'vendor_document_uploaded')
      and ${eventLogs.metadata}->>'vendorAccountId' = ${portalAccount}::text)
    or (${eventLogs.eventType} = ${boardPost} and not exists (select 1 from portal_order_changes later
      where later.entity_id = ${eventLogs.entityId} and later.event_type in (${boardEvents}) and later.created_at > ${eventLogs.createdAt})))`,
}).link(eventLogs);

// A document event opens its file to the shop, so it may only name a file this
// person just added to that job. Other events may not name one.
export const portalEventsInsert = pgPolicy("portal_event_logs_insert", {
  for: "insert",
  to: portalRole,
  withCheck: sql`${eventLogs.portalUserId} = ${portalUser} and ${eventLogs.userId} is null and not ${eventLogs.isDismissed}
    and ${eventLogs.metadata}->>'vendorAccountId' = ${portalAccount}::text
    and ${eventLogs.eventType} in ('job_reserved', 'vendor_report', 'vendor_packing_slip', 'vendor_document_uploaded', 'tracking_numbers_added', 'status_change')
    and case when ${eventLogs.eventType} in ('vendor_packing_slip', 'vendor_document_uploaded')
      then (${eventLogs.metadata}->>'attachmentId', ${eventLogs.eventType}, ${eventLogs.entityId}) in (
        select upload.attachment_id::text, upload.event_type, link.order_id::text
        from portal_new_uploads upload inner join order_attachments link on link.attachment_id = upload.attachment_id)
      else not ${eventLogs.metadata} ? 'attachmentId' end
    and ${eventOrder}`,
}).link(eventLogs);

export const portalOrderAttachmentsRead = pgPolicy("portal_order_attachments_read", {
  for: "select",
  to: portalRole,
  using: sql`${orderAttachments.orderId} in (select ${orders.id} from ${orders})`,
}).link(orderAttachments);

export const portalOrderAttachmentsInsert = pgPolicy("portal_order_attachments_insert", {
  for: "insert",
  to: portalRole,
  withCheck: sql`${isCurrentOrder(orderAttachments.orderId)}
    and ${orderAttachments.attachmentId} in (select ${portalNewUploads.attachmentId} from ${portalNewUploads})`,
}).link(orderAttachments);

// Three ways to reach a file: a drawing of a visible part, a document recorded
// for this shop, or an extra published by the job's latest board post, which is
// the only post portal_event_logs_read shows.
export const portalAttachmentsRead = pgPolicy("portal_attachments_read", {
  for: "select",
  to: portalRole,
  using: sql`${attachments.id} in (select ${partDrawings.attachmentId} from ${partDrawings})
    or (not ${attachments.isProtected}
      and (${attachments.documentKind} is not null or ${attachments.s3Key} like 'vendor-uploads/%')
      and (${attachments.id}::text, coalesce(${attachments.documentKind}::text, 'upload')) in (
        select link.attachment_id::text, case event.event_type when 'pdf_generated' then 'purchase_order'
          when 'vendor_packing_slip' then 'packing_slip' when 'vendor_document_uploaded' then 'upload' end
        from order_attachments link inner join event_logs event on event.entity_type = 'order'
          and event.entity_id = link.order_id::text and event.metadata->>'attachmentId' = link.attachment_id::text
        where event.metadata->>'vendorAccountId' = ${portalAccount}::text))
    or (not ${attachments.isProtected} and ${attachments.documentKind} is null and ${attachments.s3Key} not like 'vendor-uploads/%'
      and ${attachments.id} in (
        select link.attachment_id
        from order_attachments link inner join event_logs event on event.entity_type = 'order'
          and event.entity_id = link.order_id::text and event.metadata->'publishedAttachmentIds' ? link.attachment_id::text
        where event.event_type = ${boardPost}))`,
}).link(attachments);

export const portalAttachmentsInsert = pgPolicy("portal_attachments_insert", {
  for: "insert",
  to: portalRole,
  withCheck: sql`${liveShop} and ${attachments.uploadedByPortalUser} = ${portalUser} and ${attachments.uploadedBy} is null
    and not ${attachments.isProtected} and ${attachments.s3Key} like 'vendor-uploads/%' and ${attachments.createdAt} = localtimestamp
    and ((${attachments.source} = 'user_upload' and ${attachments.documentKind} is null)
      or (${attachments.source} = 'generated' and ${attachments.documentKind} = 'packing_slip'))`,
}).link(attachments);

export const portalTrackingRead = pgPolicy("portal_order_tracking_numbers_read", {
  for: "select",
  to: portalRole,
  using: sql`${orderTrackingNumbers.orderId} in (select ${orders.id} from ${orders} where ${orders.vendorAccountId} = ${portalAccount})`,
}).link(orderTrackingNumbers);

export const portalTrackingInsert = pgPolicy("portal_order_tracking_numbers_insert", {
  for: "insert",
  to: portalRole,
  withCheck: isCurrentOrder(orderTrackingNumbers.orderId),
}).link(orderTrackingNumbers);

export const portalReservationsRead = pgPolicy("portal_job_reservations_read", {
  for: "select",
  to: portalRole,
  using: sql`${liveShop} and ${jobReservations.vendorAccountId} = ${portalAccount}`,
}).link(jobReservations);

export const portalReservationsInsert = pgPolicy("portal_job_reservations_insert", {
  for: "insert",
  to: portalRole,
  withCheck: sql`${jobReservations.vendorAccountId} = ${portalAccount} and ${jobReservations.portalUserId} = ${portalUser}
    and ${jobReservations.userId} is null and ${jobReservations.seenBy} = '{}' and ${isOpenOrder(jobReservations.orderId)}`,
}).link(jobReservations);

export const portalUpdatesRead = pgPolicy("portal_vendor_job_updates_read", {
  for: "select",
  to: portalRole,
  using: sql`${liveShop} and ${vendorJobUpdates.vendorAccountId} = ${portalAccount}`,
}).link(vendorJobUpdates);

export const portalUpdatesInsert = pgPolicy("portal_vendor_job_updates_insert", {
  for: "insert",
  to: portalRole,
  withCheck: sql`${vendorJobUpdates.vendorAccountId} = ${portalAccount} and ${vendorJobUpdates.portalUserId} = ${portalUser}
    and ${vendorJobUpdates.userId} is null and ${vendorJobUpdates.kind} in ('delay', 'problem', 'question')
    and ${vendorJobUpdates.message} is not null and ${vendorJobUpdates.reply} is null
    and ${vendorJobUpdates.repliedAt} is null and ${vendorJobUpdates.repliedBy} is null
    and ${vendorJobUpdates.seenBy} = '{}' and ${vendorJobUpdates.vendorReadAt} is null
    and ${isCurrentOrder(vendorJobUpdates.orderId)}`,
}).link(vendorJobUpdates);

// The role can only write the read-receipt columns.
export const portalUpdatesUpdate = pgPolicy("portal_vendor_job_updates_update", {
  for: "update",
  to: portalRole,
  using: sql`${liveShop} and ${vendorJobUpdates.vendorAccountId} = ${portalAccount}`,
  withCheck: sql`${vendorJobUpdates.vendorAccountId} = ${portalAccount} and ${vendorJobUpdates.vendorReadBy} is null
    and ${vendorJobUpdates.vendorReadByPortalUser} = ${portalUser}`,
}).link(vendorJobUpdates);

export const portalFeedbackRead = pgPolicy("portal_vendor_job_feedback_read", {
  for: "select",
  to: portalRole,
  using: sql`${liveShop} and ${vendorJobFeedback.vendorAccountId} = ${portalAccount}`,
}).link(vendorJobFeedback);

export const portalFeedbackInsert = pgPolicy("portal_vendor_job_feedback_insert", {
  for: "insert",
  to: portalRole,
  withCheck: sql`${vendorJobFeedback.vendorAccountId} = ${portalAccount} and ${vendorJobFeedback.submittedBy} = ${portalUser}
    and ${vendorJobFeedback.source} = 'vendor' and ${isOpenOrder(vendorJobFeedback.orderId)}`,
}).link(vendorJobFeedback);

export const portalAccessLogsInsert = pgPolicy("portal_access_logs_insert", {
  for: "insert",
  to: portalRole,
  withCheck: sql`${liveShop} and ${portalAccessLogs.accountId} = ${portalAccount} and ${portalAccessLogs.userId} = ${portalUser}
    and ${portalAccessLogs.source} = 'portal'`,
}).link(portalAccessLogs);
