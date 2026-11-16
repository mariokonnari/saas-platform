-- Audit foundation, stop 2 (ADR 0010 and its amendments of 2026-11-13; notes N257 and N259): the audit schema, the two
-- partitioned tables, their DEFAULT partitions, the append-only triggers and the grants, written by hand (a custom
-- migration: drizzle-kit cannot express PARTITION BY, ADR 0007 amendment A1, so none of this is in schema.ts).
-- It follows S11 (packages/db/test/audit-partitioning.test.ts), which showed on PostgreSQL 18.6 what each statement does.
-- No dated partition is created here: dates in a migration go stale, and `ops audit-partitions` (stop 3) creates the
-- months, each with its own TRUNCATE trigger, because a statement trigger is not cloned to partitions (assumption 34).
-- The migration runs as the migration role, which therefore owns every object below.

CREATE SCHEMA "audit";--> statement-breakpoint
GRANT USAGE ON SCHEMA "audit" TO saas_runtime, saas_erasure;--> statement-breakpoint

CREATE TABLE "audit"."audit_logs" (
	"id" uuid NOT NULL DEFAULT gen_random_uuid(),
	"occurred_at" timestamp with time zone NOT NULL DEFAULT now(),
	"organization_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_user_id" uuid,
	"actor_label" text,
	"actor_role" text,
	"target_type" text NOT NULL,
	"target_id" uuid,
	"metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
	"correlation_id" uuid,
	CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id", "occurred_at"),
	CONSTRAINT "audit_logs_organization_id_id_occurred_at_unique" UNIQUE ("organization_id", "id", "occurred_at"),
	CONSTRAINT "audit_logs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations" ("id") ON DELETE RESTRICT,
	CONSTRAINT "audit_logs_action_check" CHECK ("action" ~ '^[a-z][a-z_]{0,39}\.[a-z][a-z_]{0,39}$'),
	CONSTRAINT "audit_logs_actor_type_check" CHECK ("actor_type" IN ('user', 'system')),
	CONSTRAINT "audit_logs_actor_check" CHECK (
		("actor_type" = 'user' AND "actor_user_id" IS NOT NULL AND "actor_label" IS NULL AND "actor_role" IS NOT NULL)
		OR ("actor_type" = 'system' AND "actor_user_id" IS NULL AND "actor_label" IS NOT NULL AND "actor_label" ~'^[a-z][a-z0-9-]{0,39}$' AND "actor_role" IS NULL)
	),
	CONSTRAINT "audit_logs_actor_role_check" CHECK ("actor_role" IN ('owner', 'admin', 'member', 'viewer')),
	CONSTRAINT "audit_logs_target_type_check" CHECK ("target_type" ~ '^[a-z][a-z_]{0,39}$'),
	CONSTRAINT "audit_logs_metadata_check" CHECK (jsonb_typeof("metadata") = 'object' AND octet_length("metadata"::text) <= 2048)
) PARTITION BY RANGE ("occurred_at");--> statement-breakpoint
CREATE INDEX "audit_logs_organization_id_occurred_at_id_index" ON "audit"."audit_logs" ("organization_id", "occurred_at" DESC, "id" DESC);--> statement-breakpoint
CREATE TABLE "audit"."audit_logs_default" PARTITION OF "audit"."audit_logs" DEFAULT;--> statement-breakpoint

CREATE TABLE "audit"."audit_subjects" (
	"audit_log_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"organization_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_user_id" uuid,
	"email" text,
	"display_name" text,
	CONSTRAINT "audit_subjects_pkey" PRIMARY KEY ("audit_log_id", "subject_kind", "occurred_at"),
	CONSTRAINT "audit_subjects_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations" ("id") ON DELETE RESTRICT,
	CONSTRAINT "audit_subjects_event_fk" FOREIGN KEY ("organization_id", "audit_log_id", "occurred_at") REFERENCES "audit"."audit_logs" ("organization_id", "id", "occurred_at"),
	CONSTRAINT "audit_subjects_subject_kind_check" CHECK ("subject_kind" IN ('actor', 'target')),
	CONSTRAINT "audit_subjects_details_check" CHECK ("email" IS NOT NULL OR "display_name" IS NOT NULL),
	CONSTRAINT "audit_subjects_email_check" CHECK (length("email") BETWEEN 3 AND 254),
	CONSTRAINT "audit_subjects_display_name_check" CHECK (length("display_name") BETWEEN 1 AND 200)
) PARTITION BY RANGE ("occurred_at");--> statement-breakpoint
CREATE INDEX "audit_subjects_subject_user_id_index" ON "audit"."audit_subjects" ("subject_user_id") WHERE "subject_user_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE "audit"."audit_subjects_default" PARTITION OF "audit"."audit_subjects" DEFAULT;--> statement-breakpoint

CREATE FUNCTION "audit"."refuse_change"() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
	RAISE EXCEPTION 'audit rows are append-only: % on %.% is refused', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
		USING ERRCODE = '42501';
END
$$;--> statement-breakpoint
CREATE FUNCTION "audit"."refuse_subject_change"() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
	IF TG_OP = 'DELETE' AND current_user = 'saas_erasure' THEN
		RETURN OLD;
	END IF;
	RAISE EXCEPTION 'audit rows are append-only: % on %.% is refused', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
		USING ERRCODE = '42501';
END
$$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "audit"."refuse_change"() FROM PUBLIC;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "audit"."refuse_subject_change"() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER "audit_logs_refuse_change" BEFORE UPDATE OR DELETE ON "audit"."audit_logs" FOR EACH ROW EXECUTE FUNCTION "audit"."refuse_change"();--> statement-breakpoint
CREATE TRIGGER "audit_subjects_refuse_change" BEFORE UPDATE OR DELETE ON "audit"."audit_subjects" FOR EACH ROW EXECUTE FUNCTION "audit"."refuse_subject_change"();--> statement-breakpoint
CREATE TRIGGER "audit_logs_refuse_truncate" BEFORE TRUNCATE ON "audit"."audit_logs" FOR EACH STATEMENT EXECUTE FUNCTION "audit"."refuse_change"();--> statement-breakpoint
CREATE TRIGGER "audit_logs_default_refuse_truncate" BEFORE TRUNCATE ON "audit"."audit_logs_default" FOR EACH STATEMENT EXECUTE FUNCTION "audit"."refuse_change"();--> statement-breakpoint
CREATE TRIGGER "audit_subjects_refuse_truncate" BEFORE TRUNCATE ON "audit"."audit_subjects" FOR EACH STATEMENT EXECUTE FUNCTION "audit"."refuse_change"();--> statement-breakpoint
CREATE TRIGGER "audit_subjects_default_refuse_truncate" BEFORE TRUNCATE ON "audit"."audit_subjects_default" FOR EACH STATEMENT EXECUTE FUNCTION "audit"."refuse_change"();--> statement-breakpoint

GRANT SELECT ON "audit"."audit_logs" TO saas_runtime;--> statement-breakpoint
GRANT INSERT ("organization_id", "action", "actor_type", "actor_user_id", "actor_label", "actor_role", "target_type", "target_id", "metadata", "correlation_id") ON "audit"."audit_logs" TO saas_runtime;--> statement-breakpoint
GRANT SELECT, INSERT ON "audit"."audit_subjects" TO saas_runtime;--> statement-breakpoint
GRANT SELECT, DELETE ON "audit"."audit_subjects" TO saas_erasure;
