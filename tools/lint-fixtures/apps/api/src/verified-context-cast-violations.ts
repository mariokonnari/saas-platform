// Deliberate violations of `authz:verified-context-cast` (ADR 0011 rule 3, decision D7): every way the file can tell the compiler that a
// value is a VerifiedContext. Linted as "apps/api/src/verified-context-cast-violations.ts".
import type { VerifiedContext } from "@saas/db";
import type { VerifiedContext as Ctx } from "@saas/db";
import type * as db from "@saas/db";

type Alias = VerifiedContext;
type AliasOfAlias = Readonly<Alias>;

// expect: authzContext/no-verified-context-cast authz:verified-context-cast as
export const a = value as VerifiedContext;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast angle-bracket
export const b = <VerifiedContext>value;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast double-cast
export const c = value as unknown as VerifiedContext;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast union
export const d = value as VerifiedContext | null;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast generic
export const e = value as Readonly<VerifiedContext>;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast alias-import
export const f = value as Ctx;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast type-alias
export const g = value as Alias;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast alias-of-alias
export const h = value as AliasOfAlias;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast namespace
export const i = value as db.VerifiedContext;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast import-type
export const j = value as import("@saas/db").VerifiedContext;
// expect: authzContext/no-verified-context-cast authz:verified-context-cast type-guard
export const isContext = (x: unknown): x is VerifiedContext => typeof x === "object";
// expect: authzContext/no-verified-context-cast authz:verified-context-cast asserts
export function assertContext(x: unknown): asserts x is Ctx {}
// expect: authzContext/no-verified-context-cast authz:verified-context-cast late-alias
export const k = value as Later;
type Later = VerifiedContext[];
