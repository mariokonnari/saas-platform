// Control for `authz:verified-context-cast`: code that uses the type without casting to it. No expectations: the rule must stay silent.
import type { VerifiedContext } from "@saas/db";

export function scoped(context: VerifiedContext): string {
  return context.organizationId;
}
export const read = (request: { organization: VerifiedContext | null }) => request.organization;
export const other = value as unknown;
export const text = value as string;
export const named = { VerifiedContext: 1 }.VerifiedContext;
export type Holder = { context: VerifiedContext };
export const satisfied = (value satisfies unknown) as Record<string, unknown>;
