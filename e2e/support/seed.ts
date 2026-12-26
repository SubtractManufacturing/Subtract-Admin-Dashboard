/** Rows every spec may rely on. Specs create anything else they need. */
import { spawnSync } from "node:child_process";
import postgres from "postgres";

import { STAFF_USERS } from "../../app/test/mocks/users";
import { DATABASE_URL, ROOT } from "./env";

const FLAGS_ON = [
  "admin_console_access",
  "events_access_all",
  "events_nav_visible",
  "outbound_email_enabled",
  "stripe_payment_links",
  "price_calculator_all",
];

/**
 * The product's own email seeder (`scripts/seed-email-config.ts`), then what it
 * leaves to an admin: an active sender, a signature and an order confirmation. The bodies it
 * writes for the two "quote received" templates do not fit their layout and
 * would refuse to send, so they are replaced too.
 */
async function seedEmail(sql: postgres.Sql) {
  const seeded = spawnSync(process.execPath, ["--import", "tsx", "scripts/seed-email-config.ts"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL },
    encoding: "utf8",
  });
  if (seeded.status !== 0) throw new Error(`Email seeding failed:\n${seeded.stdout}\n${seeded.stderr}`);

  const [identity] = await sql`
    update email_identities set from_email = 'sales@shop.example', is_archived = false, is_default = true
    returning id`;
  await sql`
    update email_settings set value = 'The shop team', kind = 'merge' where key in ('default_signature', 'default_footer')`;
  await sql`
    update email_templates set body_copy = ${sql.json({ body: "We received your request {{quoteNumber}}." })}
    where layout_slug = 'branded-markdown'`;
  await sql`insert into email_templates ${sql({
    slug: "order-confirmation",
    name: "Order Confirmation",
    layout_slug: "branded-markdown",
    context_key: "order_confirmation",
    email_identity_id: identity.id,
    subject_template: "Order {{orderNumber}} confirmed",
    to_template: "{{customerEmail}}",
    body_copy: sql.json({ body: "Hi {{customerName}},\n\nWe have started work on order **{{orderNumber}}**." }),
    required_attachment_document_kinds: sql.json([]),
  })}`;
}

export async function seedBaseline() {
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`insert into users ${sql(
    STAFF_USERS.map(({ id, email, name, role }) => ({ id, email, name, role, status: "active" })),
  )}`;
  // A finished cutover (ADR-0014). Anything earlier puts the site behind the maintenance gate.
  await sql`insert into cutover_state ${sql({ id: 1, stage: "unlocked" })}`;
  await sql`insert into feature_flags ${sql(FLAGS_ON.map((key) => ({ key, name: key, enabled: true })))}`;
  await seedEmail(sql);
  await sql.end();
}
