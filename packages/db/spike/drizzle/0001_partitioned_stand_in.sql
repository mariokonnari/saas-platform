-- HAND-WRITTEN (runnable spike, step c). drizzle-kit cannot express PARTITION BY (brief, finding 16f), so
-- this table is plain SQL and is NOT in spike/schema.ts. It stands in for the audit tables of ADR 0010.
-- The tablesFilter in spike/drizzle.config.ts keeps push, pull and studio from ever touching it.
CREATE TABLE "spike_audit_like" (
	"id" bigint NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"organization_id" uuid NOT NULL,
	"action" text NOT NULL,
	CONSTRAINT "spike_audit_like_pk" PRIMARY KEY ("id", "occurred_at")
) PARTITION BY RANGE ("occurred_at");
--> statement-breakpoint
CREATE TABLE "spike_audit_like_2026_10" PARTITION OF "spike_audit_like"
	FOR VALUES FROM ('2026-10-01 00:00:00+00') TO ('2026-11-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE "spike_audit_like_default" PARTITION OF "spike_audit_like" DEFAULT;
