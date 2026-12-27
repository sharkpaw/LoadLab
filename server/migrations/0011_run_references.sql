ALTER TABLE "runs" ADD COLUMN "external_ref" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "idempotency_request" text;--> statement-breakpoint
CREATE INDEX "runs_external_ref_index" ON "runs" USING btree ("external_ref");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_idempotencyKey_unique" UNIQUE("idempotency_key");