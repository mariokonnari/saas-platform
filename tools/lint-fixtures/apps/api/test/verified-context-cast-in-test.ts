// Control for `authz:verified-context-cast`: a test file casts on purpose (the forgery tests prove the runtime refusal). Not checked.
import type { VerifiedContext } from "@saas/db";

export const forged = { organizationId, userId, role } as unknown as VerifiedContext;
