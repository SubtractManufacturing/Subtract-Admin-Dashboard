CREATE TABLE "switch_audit" (
	"id" serial PRIMARY KEY NOT NULL,
	"actor" text NOT NULL,
	"account_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"request" jsonb NOT NULL,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "switch_audit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "addresses" ADD COLUMN "last_used_at" timestamp;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "discord_id" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "billing_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shipping_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "address_snapshot_at" timestamp;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "acknowledged_reviews" jsonb;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "address_reviews" jsonb;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "checkout_imported_at" timestamp;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "billing_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "shipping_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "address_snapshot_at" timestamp;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "acknowledged_reviews" jsonb;