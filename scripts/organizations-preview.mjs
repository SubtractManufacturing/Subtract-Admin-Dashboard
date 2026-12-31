// Standalone local harness. No production imports of this file.
// node --import tsx scripts/organizations-preview.mjs switch|unlocked [postgres port]
import { randomUUID } from "node:crypto";
import { cp, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import express from "express";
import postgres from "postgres";
import { createRequestHandler } from "@remix-run/express";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

const [stage, pgPort = "56483"] = process.argv.slice(2);
if (!["switch", "unlocked"].includes(stage) || !/^\d{4,5}$/.test(pgPort))
  throw Error("Expected switch or unlocked and local PostgreSQL port");
const port = stage === "switch" ? 3911 : 3912;
const host = stage === "switch" ? "127.0.0.1" : "127.0.0.2";
const origin = "http://" + host + ":" + port;
const database = "org_preview_" + randomUUID().replaceAll("-", "");
const base = "postgres://postgres@127.0.0.1:" + pgPort + "/";
for (const key of Object.keys(process.env)) {
  if (!/^(path|systemroot|temp|tmp|home|userprofile|windir)$/i.test(key))
    delete process.env[key];
}
Object.assign(process.env, {
  DATABASE_URL: base + database,
  SUPABASE_URL: origin,
  SUPABASE_ANON_KEY: "preview",
  PUBLIC_APP_URL: origin,
  NODE_ENV: "production",
  AWS_EC2_METADATA_DISABLED: "true",
});
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
if (existsSync(chrome)) process.env.PUPPETEER_EXECUTABLE_PATH = chrome;
const endpoint = "http://127.0.0.1:56489";
Object.assign(process.env, {
  S3_ENDPOINT: endpoint,
  S3_BUCKET: database.replaceAll("_", "-"),
  S3_ACCESS_KEY_ID: "test",
  S3_SECRET_ACCESS_KEY: "test",
});
const { S3Client, CreateBucketCommand } = await import("@aws-sdk/client-s3");
const storage = new S3Client({
  endpoint,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});
await storage.send(new CreateBucketCommand({ Bucket: process.env.S3_BUCKET }));
const admin = postgres(base + "postgres", { max: 1 });
await admin.unsafe("create database " + database);
await admin.end();
const sql = postgres(process.env.DATABASE_URL);
await migrate(drizzle(sql), { migrationsFolder: "drizzle" });

const { db } = await import("../app/lib/db/client.ts");
const schema = await import("../app/lib/db/schema.ts");
const { recordShadowStage, switchFromShadow, setCutoverStage } =
  await import("../app/lib/organizations/stage.server.ts");
const { runSync } = await import("../app/lib/organizations/sync.server.ts");
const { saveReview } =
  await import("../app/lib/organizations/review.server.ts");
const roles = ["Admin", "Dev", "User"];
const identities = Object.fromEntries(
  roles.map((role) => [
    role,
    {
      id: randomUUID(),
      email: role.toLowerCase() + "@example.invalid",
      role,
      name: "Preview " + role,
    },
  ]),
);
await db.insert(schema.users).values(Object.values(identities));
const actor = { userId: identities.Admin.id };
await recordShadowStage();
const customers = await db
  .insert(schema.customers)
  .values([
    {
      displayName: "Northline - Avery",
      companyName: "Northline Tools",
      contactName: "Avery Lane",
      phone: "555-0101",
      email: "avery@northline.example.invalid",
      paymentTerms: "Net 30",
      billingAddressLine1: "12 Test Way",
      billingCity: "Portland",
      billingState: "OR",
      billingPostalCode: "97035",
      shippingAddressLine1: "50 Mock Road",
      shippingCity: "Salem",
      shippingState: "OR",
      shippingPostalCode: "97301",
    },
    {
      displayName: "Northline - Robin",
      companyName: "Northline Tools",
      contactName: "Robin Lake",
      email: "robin@northline.example.invalid",
    },
    { displayName: "Morgan Reed", email: "morgan@example.invalid" },
  ])
  .returning();
const [vendor] = await db
  .insert(schema.vendors)
  .values({
    displayName: "Copper Mill",
    companyName: "Copper Mill",
    discordId: "123456789012345678",
    contactName: "Casey Park",
    paymentTerms: "Net 15",
    email: "casey@mill.example.invalid",
  })
  .returning();
for (const seen of [...customers, vendor])
  await saveReview(
    {
      type: seen === vendor ? "vendor" : "customer",
      id: seen.id,
      seen,
      changes: {},
    },
    actor,
  );
const refs = { customerId: customers[0].id, vendorId: vendor.id };
const [quote] = await db
  .insert(schema.quotes)
  .values({
    ...refs,
    quoteNumber: "Q-101",
    subtotal: "250",
    total: "250",
    status: "Draft",
  })
  .returning();
const [order] = await db
  .insert(schema.orders)
  .values({ ...refs, orderNumber: "O-101" })
  .returning();
const item = { name: "Aluminum fixture", quantity: 2, unitPrice: "125" };
await db
  .insert(schema.quoteLineItems)
  .values({ ...item, quoteId: quote.id, totalPrice: "250" });
await db.insert(schema.orderLineItems).values({ ...item, orderId: order.id });
await db
  .insert(schema.customerCommunications)
  .values({
    customerId: refs.customerId,
    method: "call",
    note: "Confirm fixture finish",
    createdBy: actor.userId,
  });
await runSync(actor);
await db.transaction((tx) => switchFromShadow(tx, actor));
const [customer] =
  await sql`select * from accounts where legacy_customer_id = 1`;
const [shop] = await sql`select * from accounts where legacy_vendor_id = 1`;
if (stage === "unlocked") {
  // Fixture only. Never point at an existing DB or claim this rehearses Unlock.
  const { moveVendorDiscordIds } = await import("../app/lib/organizations/unlock.server.ts");
  const { backfillTransactionAddresses } = await import("../app/lib/transaction-addresses.server.ts");
  await db.transaction(backfillTransactionAddresses);
  await db.transaction(moveVendorDiscordIds);
  await setCutoverStage("unlocked", { actor, source: "user" });
  // Synthetic checkout followed by a Net 30 quote. No Stripe requests.
  const { initializeTransactionAddresses, importOrderAddresses } =
    await import("../app/lib/transaction-addresses.server.ts");
  const [paid] = await db.insert(schema.quotes).values({
    quoteNumber: "Q-100", customerAccountId: customer.id, status: "Accepted",
    convertedToOrderId: order.id, total: "250", subtotal: "250",
  }).returning();
  await initializeTransactionAddresses("quote", paid.id);
  await sql`update orders set source_quote_id = ${paid.id} where id = ${order.id}`;
  await importOrderAddresses(order.id, {
    shipping: { line1: "88 New Dock", city: "Portland", state: "OR", postalCode: "97205", country: "US", line2: null },
  }, customer.id, paid.id);
  const [next] = await db.insert(schema.quotes).values({
    quoteNumber: "Q-102", customerAccountId: customer.id, status: "Draft",
  }).returning();
  await initializeTransactionAddresses("quote", next.id);
  const { addContact, addAddress, createAccount } =
    await import("../app/lib/organizations/accounts.server.ts");
  await addContact(customer.organization_id, {
    name: "Taylor River",
    role: "Purchasing",
    email: "taylor@example.invalid",
  });
  await addAddress(customer.organization_id, {
    label: "Receiving",
    line1: "77 Example Court",
    city: "Salem",
  });
  await createAccount(
    "vendor",
    { paymentTerms: "Net 45" },
    { organizationId: customer.organization_id },
  );
}
await sql.end();
const app = express();
app.use((req, res, next) => {
  if (
    req.headers.host !== new URL(origin).host ||
    (req.headers.origin && req.headers.origin !== origin)
  )
    return res.sendStatus(403);
  next();
});
const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
// Staff pages need a verified authenticator and an `aal2` token.
const authUser = (user) => ({
  ...user,
  user_metadata: { name: user.name },
  app_metadata: {},
  factors: [{ id: "totp-" + user.id, factor_type: "totp", status: "verified" }],
  created_at: new Date().toISOString(),
});
app.get("/__role/:role", (req, res) => {
  if (!roles.includes(req.params.role)) return res.sendStatus(404);
  const user = identities[req.params.role];
  const expiresAt = Math.floor(Date.now() / 1000) + 86400;
  const session = {
    access_token: [
      b64url({ alg: "HS256", typ: "JWT" }),
      b64url({ sub: user.id, aal: "aal2", exp: expiresAt }),
      "signature",
    ].join("."),
    refresh_token: randomUUID(),
    expires_at: expiresAt,
    user: authUser(user),
  };
  res.cookie(
    "sb-127-auth-token",
    "base64-" + b64url(session),
    { sameSite: "strict", httpOnly: true },
  );
  res.redirect("/customers");
});
app.get("/auth/v1/user", (req, res) => {
  const payload = req.headers.authorization?.split(".")[1] ?? "";
  let id;
  try {
    id = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).sub;
  } catch {
    // Not a token from /__role.
  }
  const user = Object.values(identities).find((identity) => identity.id === id);
  if (!user) return res.sendStatus(401);
  res.json(authUser(user));
});
const assets = await mkdtemp(join(tmpdir(), "organizations-assets-"));
await cp("build/client", assets, { recursive: true });
app.use(express.static(assets));
app.all(
  "*",
  createRequestHandler({
    build: await import("../build/server/index.js"),
    mode: "production",
  }),
);
app.listen(port, host, () =>
  console.log({
    database,
    stage,
    login: origin + "/__role/Admin",
    customer: customer.id,
    vendor: shop.id,
    quote: quote.id,
    order: order.id,
  }),
);
