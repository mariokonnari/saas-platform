// Deliberate violation of `authz:verified-context-cast` inside the data layer, beside the context module but not it: only
// packages/db/src/context.ts may cast. Linted as "packages/db/src/verified-context-cast-violations.ts".
import type { VerifiedContext } from "./context.js";

// expect: authzContext/no-verified-context-cast authz:verified-context-cast data-layer
export const forged = Object.freeze(facts) as VerifiedContext;
