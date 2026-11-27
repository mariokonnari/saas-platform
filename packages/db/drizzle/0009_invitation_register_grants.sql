-- Orgs-and-invites step, stop 4b (ADR 0014 D2 and its amendment; brief notes N324 and N357): registering through an invitation ADOPTS an
-- unverified account (signed up, never verified, no credential) and replaces its name with the one the invitee typed, because whoever
-- signed up first may not own the mailbox (the pre-hijacking class of ADR 0013 D1). The runtime role could UPDATE only
-- users.email_verified_at (migration 0004). The owner's decision at stop 4b: it may now update the name and updated_at (a name change is a
-- profile change, the meaning N195 gave updated_at), and still never the email or the id, so who an account belongs to (its address)
-- cannot be rewritten. Written by hand, in the same commit as the code that uses it. Mirrored in grants-manifest.txt. The erasure role
-- gets nothing.
GRANT UPDATE ("name", "updated_at") ON "public"."users" TO saas_runtime;
