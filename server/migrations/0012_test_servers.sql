CREATE TABLE "test_servers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"location" text DEFAULT '' NOT NULL,
	"labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"key_hash" text,
	"pair_hash" text,
	"pair_expires_at" timestamp with time zone,
	"info" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "test_servers_pairHash_unique" UNIQUE("pair_hash"),
	CONSTRAINT "test_servers_kind_check" CHECK ("test_servers"."kind" IN ('computer', 'server'))
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "test_server_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "test_server_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "test_server_label" text;