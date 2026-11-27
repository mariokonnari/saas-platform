-- Orgs-and-invites step, stop 2 (ADR 0014): the runtime role's access to invitations, written by hand (a custom migration).
-- Nothing is granted by default (ADR 0007, note N81 decision D2), the table owner is the migration role, and every privilege of
-- the runtime role is one of these lines, mirrored in grants-manifest.txt. Each grant is the minimum the invitation functions
-- planned in ADR 0014 need; stop 4 builds them (the precedent of migration 0004, granted one stop before its functions).
-- The erasure role gets nothing: its only table is audit.audit_subjects.
--
-- NOT here, on purpose (note N335): memberships and organizations keep the SELECT of migration 0002. Their writes (create an
-- organization, change a role, remove, leave, accept, rename) need INSERT on memberships, UPDATE (role) and DELETE on
-- memberships, and INSERT and UPDATE (name, updated_at) on organizations; they come with the code of stop 3, in that stop's
-- own migration, because 0002 records that the runtime role gets what a step's code uses and tests pin the refusals until then.

-- An invitation can be listed and created, and deleted (accept and revoke delete it; ADR 0014 D9). The INSERT is column-level:
-- id, created_at, expires_at and token_hash are not in it, so the id and both times come from their defaults (the database's
-- clock decides the expiry), and no row is born with a token hash: only the job that sends the email sets one.
GRANT SELECT, DELETE ON "public"."invitations" TO saas_runtime;--> statement-breakpoint
GRANT INSERT ("organization_id", "email", "role", "invited_by_user_id") ON "public"."invitations" TO saas_runtime;--> statement-breakpoint
-- The one column the application changes: the invitation job stores the hash of the link it sends, and a retry replaces it.
-- Everything else is immutable for the runtime role: an invitation cannot be moved to another organization, re-addressed,
-- upgraded to another role, given another inviter, or have its expiry pushed out.
GRANT UPDATE ("token_hash") ON "public"."invitations" TO saas_runtime;
