-- ADR-0014, Shadow. Sync populates the copy after deployment.
CREATE TYPE organization_kind AS ENUM ('business', 'individual');--> statement-breakpoint
CREATE TYPE account_type AS ENUM ('customer', 'vendor');--> statement-breakpoint
CREATE TYPE cutover_stage AS ENUM ('shadow', 'switch', 'unlocked');--> statement-breakpoint
CREATE TYPE planned_merge_status AS ENUM ('planned', 'applied', 'held_back');--> statement-breakpoint

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind organization_kind NOT NULL,
  name text NOT NULL,
  phone text,
  website text,
  merged_into_organization_id uuid CONSTRAINT organizations_merged_into_organization_id_organizations_id_fk REFERENCES organizations(id),
  legacy_customer_id integer,
  legacy_vendor_id integer,
  is_archived boolean DEFAULT false NOT NULL,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX organizations_name_idx ON organizations(name);--> statement-breakpoint
CREATE UNIQUE INDEX organizations_legacy_customer_id_idx ON organizations(legacy_customer_id);--> statement-breakpoint
CREATE UNIQUE INDEX organizations_legacy_vendor_id_idx ON organizations(legacy_vendor_id);--> statement-breakpoint

CREATE TABLE contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text,
  title text,
  email text,
  phone text,
  merged_into_contact_id uuid CONSTRAINT contacts_merged_into_contact_id_contacts_id_fk REFERENCES contacts(id),
  is_archived boolean DEFAULT false NOT NULL,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX contacts_active_email_idx ON contacts(lower(trim(email))) WHERE is_archived = false AND email IS NOT NULL;--> statement-breakpoint

CREATE TABLE organization_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL CONSTRAINT organization_contacts_organization_id_organizations_id_fk REFERENCES organizations(id),
  contact_id uuid NOT NULL CONSTRAINT organization_contacts_contact_id_contacts_id_fk REFERENCES contacts(id),
  role text,
  is_primary boolean DEFAULT false NOT NULL,
  is_archived boolean DEFAULT false NOT NULL,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX organization_contacts_org_contact_idx ON organization_contacts(organization_id, contact_id);--> statement-breakpoint
CREATE INDEX organization_contacts_contact_idx ON organization_contacts(contact_id);--> statement-breakpoint
CREATE UNIQUE INDEX organization_contacts_one_primary_idx ON organization_contacts(organization_id) WHERE is_primary = true AND is_archived = false;--> statement-breakpoint

CREATE TABLE contact_email_aliases (
  contact_id uuid NOT NULL CONSTRAINT contact_email_aliases_contact_id_contacts_id_fk REFERENCES contacts(id),
  email text NOT NULL,
  created_at timestamp DEFAULT now() NOT NULL,
  CONSTRAINT contact_email_aliases_contact_id_email_pk PRIMARY KEY (contact_id, email)
);--> statement-breakpoint
CREATE INDEX contact_email_aliases_email_idx ON contact_email_aliases(email);--> statement-breakpoint

CREATE TABLE addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL CONSTRAINT addresses_organization_id_organizations_id_fk REFERENCES organizations(id),
  label text,
  line1 text,
  line2 text,
  city text,
  state text,
  postal_code text,
  country text DEFAULT 'US',
  is_default_shipping boolean DEFAULT false NOT NULL,
  is_archived boolean DEFAULT false NOT NULL,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX addresses_organization_idx ON addresses(organization_id);--> statement-breakpoint
CREATE UNIQUE INDEX addresses_one_default_shipping_idx ON addresses(organization_id) WHERE is_default_shipping = true AND is_archived = false;--> statement-breakpoint

CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL CONSTRAINT accounts_organization_id_organizations_id_fk REFERENCES organizations(id),
  type account_type NOT NULL,
  payment_terms text,
  billing_address_id uuid CONSTRAINT accounts_billing_address_id_addresses_id_fk REFERENCES addresses(id),
  discord_id text,
  legacy_address text,
  notes text,
  legacy_customer_id integer,
  legacy_vendor_id integer,
  is_archived boolean DEFAULT false NOT NULL,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL,
  CONSTRAINT accounts_id_type_unique UNIQUE (id, type),
  CONSTRAINT accounts_legacy_type_check CHECK (
    (legacy_customer_id IS NULL OR type = 'customer') AND
    (legacy_vendor_id IS NULL OR type = 'vendor')
  )
);--> statement-breakpoint
CREATE UNIQUE INDEX accounts_organization_type_idx ON accounts(organization_id, type);--> statement-breakpoint
CREATE UNIQUE INDEX accounts_legacy_customer_id_idx ON accounts(legacy_customer_id);--> statement-breakpoint
CREATE UNIQUE INDEX accounts_legacy_vendor_id_idx ON accounts(legacy_vendor_id);--> statement-breakpoint

CREATE TABLE organization_attachments (
  organization_id uuid NOT NULL CONSTRAINT organization_attachments_organization_id_organizations_id_fk REFERENCES organizations(id),
  attachment_id uuid NOT NULL CONSTRAINT organization_attachments_attachment_id_attachments_id_fk REFERENCES attachments(id) ON DELETE CASCADE,
  created_at timestamp DEFAULT now() NOT NULL,
  CONSTRAINT organization_attachments_organization_id_attachment_id_pk PRIMARY KEY (organization_id, attachment_id)
);--> statement-breakpoint

CREATE TABLE organization_communications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL CONSTRAINT organization_communications_organization_id_organizations_id_fk REFERENCES organizations(id),
  contact_id uuid CONSTRAINT organization_communications_contact_id_contacts_id_fk REFERENCES contacts(id),
  method communication_method NOT NULL,
  note text NOT NULL,
  created_by text NOT NULL CONSTRAINT organization_communications_created_by_users_id_fk REFERENCES users(id),
  created_at timestamp DEFAULT now() NOT NULL,
  is_archived boolean DEFAULT false NOT NULL
);--> statement-breakpoint
CREATE INDEX organization_communications_organization_idx ON organization_communications(organization_id);--> statement-breakpoint
CREATE INDEX organization_communications_created_at_idx ON organization_communications(created_at);--> statement-breakpoint

CREATE TABLE cutover_state (
  id integer PRIMARY KEY DEFAULT 1,
  stage cutover_stage NOT NULL,
  maintenance_gate boolean DEFAULT false NOT NULL,
  changed_at timestamp DEFAULT now() NOT NULL,
  changed_by text CONSTRAINT cutover_state_changed_by_users_id_fk REFERENCES users(id),
  CONSTRAINT cutover_state_single_row_check CHECK (id = 1)
);--> statement-breakpoint

CREATE TABLE cutover_review_marks (
  legacy_type account_type NOT NULL,
  legacy_id integer NOT NULL,
  result_fingerprint text NOT NULL,
  reviewed_by text NOT NULL CONSTRAINT cutover_review_marks_reviewed_by_users_id_fk REFERENCES users(id),
  reviewed_at timestamp DEFAULT now() NOT NULL,
  CONSTRAINT cutover_review_marks_legacy_type_legacy_id_pk PRIMARY KEY (legacy_type, legacy_id)
);--> statement-breakpoint

CREATE TABLE planned_merges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status planned_merge_status DEFAULT 'planned' NOT NULL,
  field_choices jsonb DEFAULT '{}'::jsonb NOT NULL,
  note text,
  created_by text CONSTRAINT planned_merges_created_by_users_id_fk REFERENCES users(id),
  approved_by text CONSTRAINT planned_merges_approved_by_users_id_fk REFERENCES users(id),
  approved_at timestamp,
  applied_at timestamp,
  status_detail text,
  result jsonb,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX planned_merges_status_idx ON planned_merges(status);--> statement-breakpoint

CREATE TABLE planned_merge_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  planned_merge_id uuid NOT NULL CONSTRAINT planned_merge_members_planned_merge_id_planned_merges_id_fk REFERENCES planned_merges(id) ON DELETE CASCADE,
  legacy_type account_type NOT NULL,
  legacy_id integer NOT NULL,
  is_survivor boolean DEFAULT false NOT NULL,
  approved_fingerprint text,
  created_at timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX planned_merge_members_legacy_idx ON planned_merge_members(legacy_type, legacy_id);--> statement-breakpoint
CREATE INDEX planned_merge_members_planned_merge_idx ON planned_merge_members(planned_merge_id);--> statement-breakpoint
CREATE UNIQUE INDEX planned_merge_members_one_survivor_idx ON planned_merge_members(planned_merge_id) WHERE is_survivor = true;--> statement-breakpoint

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE organization_contacts ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE contact_email_aliases ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE addresses ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE organization_attachments ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE organization_communications ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE cutover_state ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE cutover_review_marks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE planned_merges ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE planned_merge_members ENABLE ROW LEVEL SECURITY;--> statement-breakpoint

ALTER TABLE quotes
  ADD COLUMN customer_account_id uuid,
  ADD COLUMN customer_account_type account_type DEFAULT 'customer' NOT NULL,
  ADD CONSTRAINT quotes_customer_account_type_check CHECK (customer_account_type = 'customer'),
  ADD CONSTRAINT quotes_customer_account_fk FOREIGN KEY (customer_account_id, customer_account_type) REFERENCES accounts(id, type),
  ADD COLUMN vendor_account_id uuid,
  ADD COLUMN vendor_account_type account_type DEFAULT 'vendor' NOT NULL,
  ADD CONSTRAINT quotes_vendor_account_type_check CHECK (vendor_account_type = 'vendor'),
  ADD CONSTRAINT quotes_vendor_account_fk FOREIGN KEY (vendor_account_id, vendor_account_type) REFERENCES accounts(id, type),
  ADD CONSTRAINT quotes_customer_present_check CHECK (customer_id IS NOT NULL OR customer_account_id IS NOT NULL),
  ALTER COLUMN customer_id DROP NOT NULL;--> statement-breakpoint
CREATE INDEX quotes_customer_account_idx ON quotes(customer_account_id);--> statement-breakpoint
CREATE INDEX quotes_vendor_account_idx ON quotes(vendor_account_id);--> statement-breakpoint

ALTER TABLE orders
  ADD COLUMN customer_account_id uuid,
  ADD COLUMN customer_account_type account_type DEFAULT 'customer' NOT NULL,
  ADD CONSTRAINT orders_customer_account_type_check CHECK (customer_account_type = 'customer'),
  ADD CONSTRAINT orders_customer_account_fk FOREIGN KEY (customer_account_id, customer_account_type) REFERENCES accounts(id, type),
  ADD COLUMN vendor_account_id uuid,
  ADD COLUMN vendor_account_type account_type DEFAULT 'vendor' NOT NULL,
  ADD CONSTRAINT orders_vendor_account_type_check CHECK (vendor_account_type = 'vendor'),
  ADD CONSTRAINT orders_vendor_account_fk FOREIGN KEY (vendor_account_id, vendor_account_type) REFERENCES accounts(id, type);--> statement-breakpoint
CREATE INDEX orders_customer_account_idx ON orders(customer_account_id);--> statement-breakpoint
CREATE INDEX orders_vendor_account_idx ON orders(vendor_account_id);--> statement-breakpoint

ALTER TABLE parts
  ADD COLUMN customer_account_id uuid,
  ADD COLUMN customer_account_type account_type DEFAULT 'customer' NOT NULL,
  ADD CONSTRAINT parts_customer_account_type_check CHECK (customer_account_type = 'customer'),
  ADD CONSTRAINT parts_customer_account_fk FOREIGN KEY (customer_account_id, customer_account_type) REFERENCES accounts(id, type);--> statement-breakpoint
CREATE INDEX parts_customer_account_idx ON parts(customer_account_id);
