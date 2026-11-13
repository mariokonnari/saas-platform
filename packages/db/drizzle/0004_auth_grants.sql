-- Auth step, stop 1a (ADR 0013): the runtime role's access to the four new tables and to one column of users, written by
-- hand (a custom migration). Nothing is granted by default (ADR 0007, note N81 decision D2), the table owner is the
-- migration role, and every privilege of the runtime role is one of these lines, mirrored in grants-manifest.txt.
-- Each grant is the minimum the functions planned in ADR 0013 need; stop 1b builds them. A later stop that needs more adds
-- its own migration, and the manifest test makes that visible in review. The erasure role gets nothing: it has no
-- privilege on any of these tables (its only table arrives with ADR 0010).

-- A password can be read (login), created (the link click) and replaced (reset, change). No DELETE: the runtime role
-- cannot remove a credential (it goes with its user, by CASCADE, only when the owner removes the user). The column
-- UPDATE leaves user_id, the key, immutable: a bug cannot hand a password hash to another account.
GRANT SELECT, INSERT ON "public"."user_credentials" TO saas_runtime;--> statement-breakpoint
GRANT UPDATE ("password_hash", "password_changed_at") ON "public"."user_credentials" TO saas_runtime;--> statement-breakpoint
-- A session can be found, created, deleted (logout, logout everywhere, rotation, cleanup) and have its two sliding
-- times moved. The column UPDATE leaves user_id, id_hash, csrf_token, created_at and absolute_expires_at immutable: a bug
-- or an injection cannot move a session to another user, change its identity, change its CSRF token (which rotates by
-- delete and insert, with the id) or extend it past its hard maximum.
GRANT SELECT, INSERT, DELETE ON "public"."sessions" TO saas_runtime;--> statement-breakpoint
GRANT UPDATE ("last_seen_at", "idle_expires_at") ON "public"."sessions" TO saas_runtime;--> statement-breakpoint
-- A token can be found, issued, deleted (a resend replaces it, cleanup removes the expired) and marked used. The column
-- UPDATE leaves token_hash, user_id, purpose and the times immutable: a used token cannot be turned into a live one for
-- another user or another purpose, and expires_at cannot be pushed out.
GRANT SELECT, INSERT, DELETE ON "public"."auth_tokens" TO saas_runtime;--> statement-breakpoint
GRANT UPDATE ("consumed_at") ON "public"."auth_tokens" TO saas_runtime;--> statement-breakpoint
-- A counter is read, created, incremented, and cleaned up: the whole table, because every column of a counter
-- changes through the one upsert and the table holds no identity (keys are hashes, there is no foreign key).
GRANT SELECT, INSERT, UPDATE, DELETE ON "public"."rate_limits" TO saas_runtime;--> statement-breakpoint
-- Verifying an address sets this one column. Name and email stay immutable for the runtime role (migration 0002 gave
-- users INSERT and SELECT only): an injection cannot rewrite who an account belongs to, and updated_at is not touched.
GRANT UPDATE ("email_verified_at") ON "public"."users" TO saas_runtime;
