-- Going-public stop 6, sub-step 6.1 (ADR 0016's amendment of 2026-12-22; brief notes N449 and N450): the runtime role's access to
-- the demo tables, written by hand (a custom migration). Nothing is granted by default (ADR 0007, note N81 decision D2), the
-- owner is the migration role, and every privilege of the runtime role is one of these lines, mirrored in grants-manifest.txt.
-- Each grant is what the code of 6.1 uses, and nothing more: the INSERT on demo_inbox comes with the worker's demo branch in
-- 6.3 (register row 38), in that sub-step's own migration. Only GRANT statements, so the version that runs today is unaffected.
-- The erasure role gets nothing. No UPDATE and no DELETE on any of the three: a demo's length, its members and its messages
-- are never rewritten by the application (the CASCADE of demo_inbox's invitation key runs as the table's owner).

-- A demo is created and read. The INSERT is column-level: created_at and expires_at come only from their defaults, so the
-- database's clock alone decides when a demo ends (24 hours, the CHECK of migration 0010).
GRANT SELECT ON "public"."demo_organizations" TO saas_runtime;--> statement-breakpoint
GRANT INSERT ("organization_id") ON "public"."demo_organizations" TO saas_runtime;--> statement-breakpoint
-- The seed and the demo accept make demo members; the identity read, the switch and the session clamp read them.
GRANT SELECT, INSERT ON "public"."demo_members" TO saas_runtime;--> statement-breakpoint
-- The Demo inbox is read through its own organization's scope.
GRANT SELECT ON "public"."demo_inbox" TO saas_runtime;
