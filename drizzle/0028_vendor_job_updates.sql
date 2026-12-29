CREATE TABLE "vendor_job_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" integer NOT NULL,
	"vendor_account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"message" text,
	"reply" text,
	"replied_at" timestamp,
	"replied_by" text,
	"seen_by" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"vendor_read_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vendor_job_updates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "vendor_job_updates" ADD CONSTRAINT "vendor_job_updates_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_job_updates" ADD CONSTRAINT "vendor_job_updates_vendor_account_id_accounts_id_fk" FOREIGN KEY ("vendor_account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_job_updates" ADD CONSTRAINT "vendor_job_updates_replied_by_users_id_fk" FOREIGN KEY ("replied_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vendor_job_updates_shop_idx" ON "vendor_job_updates" USING btree ("vendor_account_id","created_at");--> statement-breakpoint
CREATE INDEX "vendor_job_updates_pending_idx" ON "vendor_job_updates" USING btree ("order_id") WHERE "vendor_job_updates"."message" is not null and "vendor_job_updates"."replied_at" is null;