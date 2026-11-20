// Deliberate violation of `authz:verified-context-cast` in the worker. Linted as "apps/worker/src/verified-context-cast-violations.ts".
import type { VerifiedContext } from "@saas/db";

// expect: authzContext/no-verified-context-cast authz:verified-context-cast worker
export const forged = { organizationId, userId, role } as unknown as VerifiedContext;
