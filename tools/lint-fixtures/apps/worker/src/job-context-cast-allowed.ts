// Control for `authz:job-context-cast`: code that names the type without casting to it. No expectations: the rule must stay silent.
import type { JobContext } from "./job-context.js";

export const read = (context: JobContext): string => context.organizationId;
export type Holder = { context: JobContext | null };
export const other = value as unknown;
export const named = { JobContext: 1 }.JobContext;
