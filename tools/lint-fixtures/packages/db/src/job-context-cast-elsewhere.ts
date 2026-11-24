// `authz:job-context-cast` in the data layer, outside the one file that issues the context (packages/db/src/jobs/job-context.ts): the
// exemption is that exact path, not the folder. Linted as "packages/db/src/job-context-cast-elsewhere.ts".
import type { JobContext } from "./jobs/job-context.js";

// expect: authzContext/no-job-context-cast authz:job-context-cast data-layer
export const forged = Object.freeze({ organizationId }) as JobContext;
