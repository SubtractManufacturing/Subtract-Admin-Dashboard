CREATE TYPE "public"."vendor_feedback_reason" AS ENUM('pay_too_low', 'lead_time_too_short', 'too_busy', 'cannot_make', 'drawing_or_file_problem', 'other');--> statement-breakpoint
CREATE TYPE "public"."vendor_feedback_source" AS ENUM('staff', 'vendor');--> statement-breakpoint
CREATE TABLE "vendor_job_feedback" (
	"id" serial PRIMARY KEY NOT NULL,
	"vendor_account_id" uuid NOT NULL,
	"vendor_account_type" "account_type" DEFAULT 'vendor' NOT NULL,
	"order_id" integer NOT NULL,
	"reasons" "vendor_feedback_reason"[] DEFAULT '{}' NOT NULL,
	"comment" text,
	"target_pay" numeric(10, 2),
	"target_lead_time" integer,
	"not_interested" boolean NOT NULL,
	"vendor_pay" numeric(10, 2),
	"delivery_date" timestamp,
	"lead_time" integer,
	"submitted_by" text NOT NULL,
	"source" "vendor_feedback_source" NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "vendor_job_feedback_vendor_account_type_check" CHECK ("vendor_job_feedback"."vendor_account_type" = 'vendor'),
	CONSTRAINT "vendor_job_feedback_target_pay_check" CHECK ("vendor_job_feedback"."target_pay" > 0),
	CONSTRAINT "vendor_job_feedback_target_lead_time_check" CHECK ("vendor_job_feedback"."target_lead_time" > 0)
);
--> statement-breakpoint
ALTER TABLE "vendor_job_feedback" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "vendor_job_feedback" ADD CONSTRAINT "vendor_job_feedback_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_job_feedback" ADD CONSTRAINT "vendor_job_feedback_vendor_account_fk" FOREIGN KEY ("vendor_account_id","vendor_account_type") REFERENCES "public"."accounts"("id","type") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vendor_job_feedback_history_idx" ON "vendor_job_feedback" USING btree ("vendor_account_id","order_id","id");--> statement-breakpoint
CREATE INDEX "vendor_job_feedback_order_idx" ON "vendor_job_feedback" USING btree ("order_id");