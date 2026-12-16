CREATE TABLE "payment_charge_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"order_no" text NOT NULL,
	"method" text NOT NULL,
	"amount" integer NOT NULL,
	"customer_name" text DEFAULT '' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"locked_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "charge_state" text DEFAULT 'created' NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "charge_idempotency_key" text;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "locked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "locked_by" text;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "last_error" text;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_charge_outbox_payment_uq" ON "payment_charge_outbox" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_charge_outbox_key_uq" ON "payment_charge_outbox" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "payment_charge_outbox_status_idx" ON "payment_charge_outbox" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_charge_idempotency_key_uq" ON "payments" USING btree ("charge_idempotency_key");