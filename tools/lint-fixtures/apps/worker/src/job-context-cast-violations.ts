// Deliberate violations of `authz:job-context-cast` (exceptions-register row 24, orgs-and-invites stop 4a): the ways a worker file can tell
// the compiler that a value is the organization-bound JobContext. Linted as "apps/worker/src/job-context-cast-violations.ts".
import type { JobContext } from "./job-context.js";
import type { JobContext as Pass } from "./job-context.js";

type Alias = JobContext;

// expect: authzContext/no-job-context-cast authz:job-context-cast as
export const a = value as JobContext;
// expect: authzContext/no-job-context-cast authz:job-context-cast double-cast
export const b = { organizationId } as unknown as JobContext;
// expect: authzContext/no-job-context-cast authz:job-context-cast angle-bracket
export const c = <JobContext>value;
// expect: authzContext/no-job-context-cast authz:job-context-cast alias-import
export const d = value as Pass;
// expect: authzContext/no-job-context-cast authz:job-context-cast type-alias
export const e = value as Alias | null;
// expect: authzContext/no-job-context-cast authz:job-context-cast type-guard
export const isPass = (x: unknown): x is JobContext => typeof x === "object";
// expect: authzContext/no-job-context-cast authz:job-context-cast import-type
export const f = value as import("./job-context.js").JobContext;
