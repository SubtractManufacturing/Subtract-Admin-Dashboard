/** Rows every spec may rely on. Specs create anything else they need. */
import postgres from "postgres";

import { STAFF_USERS } from "../../app/test/mocks/users";
import { DATABASE_URL } from "./env";

const FLAGS_ON = [
  "admin_console_access",
  "events_access_all",
  "events_nav_visible",
  "outbound_email_enabled",
  "stripe_payment_links",
  "price_calculator_all",
];

export async function seedBaseline() {
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`insert into users ${sql(
    STAFF_USERS.map(({ id, email, name, role }) => ({ id, email, name, role, status: "active" })),
  )}`;
  // A finished cutover (ADR-0014). Anything earlier puts the site behind the maintenance gate.
  await sql`insert into cutover_state ${sql({ id: 1, stage: "unlocked" })}`;
  await sql`insert into feature_flags ${sql(FLAGS_ON.map((key) => ({ key, name: key, enabled: true })))}`;
  await sql.end();
}
