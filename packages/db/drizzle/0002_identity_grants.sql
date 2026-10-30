-- Data foundation, sub-step 3: the runtime role's access to the four tables, written by hand (a custom migration).
-- Nothing is granted by default (ADR 0007, note N81 decision D2) and the table owner is the migration role, so
-- every privilege of the runtime role is one of these lines, and the same facts are in grants-manifest.txt.
-- The runtime role gets exactly what the code of THIS step uses. A later step that needs more adds its own
-- migration with its own grant, and the manifest test makes that visible in review.
-- The erasure role gets nothing here: its only table is audit_subjects, which arrives with ADR 0010.

-- A person can be looked up and created. No UPDATE (nothing edits a user yet) and no DELETE (account deletion is
-- out of scope, ADR 0002): a bug or an injection through the runtime role cannot rewrite or remove an identity.
GRANT SELECT, INSERT ON "public"."users" TO saas_runtime;--> statement-breakpoint
-- Read only. Creating an organization has no organization context and is designed with the orgs step (register row 11).
GRANT SELECT ON "public"."organizations" TO saas_runtime;--> statement-breakpoint
-- Read only. Adding, changing and removing members need the audit writer (ADR 0002 rule 8) and the authorization
-- foundation, so the runtime role cannot yet change anyone's access or role.
GRANT SELECT ON "public"."memberships" TO saas_runtime;--> statement-breakpoint
-- The demo resource: create, read, delete.
GRANT SELECT, INSERT, DELETE ON "public"."projects" TO saas_runtime;--> statement-breakpoint
-- A column-level UPDATE, only on the columns a rename changes. organization_id and created_by_user_id (and id and
-- created_at) are immutable for the runtime role: a bug cannot move a project into another tenant, and "own" in
-- ADR 0004 cannot be handed to someone else. The migration role, the owner, can still change them.
GRANT UPDATE ("name", "updated_at") ON "public"."projects" TO saas_runtime;
