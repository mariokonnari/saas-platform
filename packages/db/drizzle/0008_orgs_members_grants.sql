-- Orgs-and-invites step, stop 3 (ADR 0014, its amendment of 2026-11-23; brief notes N335 and N341): the runtime role's writes on
-- memberships and organizations, written by hand, in the same commit as the code that uses them (migration 0002 records that the
-- runtime role gets what a step's code uses). Mirrored in grants-manifest.txt. The erasure role gets nothing.
--
-- The INSERTs are table-level, as projects' is (migration 0002): Drizzle's insert names every column of the table and sends DEFAULT
-- for the ones not given, and PostgreSQL asks for the column privilege of every column a statement names, so a column-level INSERT
-- refuses the data layer's own insert (42501; note N341). The id and the times are still never chosen by the code: it does not set
-- them, and the defaults fill them.

-- A membership is created (creating an organization makes its creator the owner; accepting an invitation, stop 4), its role is
-- changed, and it is deleted (remove and leave; removal is immediate, ADR 0002 rule 7). The UPDATE is the role alone, so a
-- membership can never be moved to another organization or handed to another person.
GRANT INSERT, DELETE ON "public"."memberships" TO saas_runtime;--> statement-breakpoint
GRANT UPDATE ("role") ON "public"."memberships" TO saas_runtime;--> statement-breakpoint
-- An organization is created (register row 11) and renamed (settings:update): only the name and updated_at change. No DELETE:
-- organization deletion is a later step with its own design (ADR 0014 D11), and an organization with audit events cannot be
-- hard-deleted anyway (audit_logs RESTRICT).
GRANT INSERT ON "public"."organizations" TO saas_runtime;--> statement-breakpoint
GRANT UPDATE ("name", "updated_at") ON "public"."organizations" TO saas_runtime;
