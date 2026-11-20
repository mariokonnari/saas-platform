// Deliberate violation of `authz:verified-context-cast` in a file whose name starts like the exempt module: the exemption is one exact
// path. Linted as "packages/db/src/contexts.ts".
import type { VerifiedContext } from "./context.js";

// expect: authzContext/no-verified-context-cast authz:verified-context-cast context-prefix
export const forged = facts as VerifiedContext;
