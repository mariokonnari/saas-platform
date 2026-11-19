// Deliberate violations: the exact path of the real packages/db/src/context.ts, which holds verifyMembership
// (register row #23). That row is an exception to ADR 0001 rule 5, and it lifts NO lint rule: the file uses
// nothing the in-package rules ban, so every one of them stays on for it. Linted as
// "packages/db/src/context.ts".

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-syntax boundary:raw-call execute
export const a = (tx: Tx) => tx.execute(q);
// expect: no-restricted-syntax boundary:raw-call query
export const b = (c: C) => c.query("select 1");

export const all = [sql, pg];

// Control for `authz:verified-context-cast`: this exact path is the one file that may cast (it issues the contexts). No
// expectation on these lines.
export const issued = Object.freeze(facts) as VerifiedContext;
export function assertIssued(context: unknown): asserts context is VerifiedContext {}
