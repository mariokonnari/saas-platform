import { eq } from "drizzle-orm";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import { organizations } from "../schema/tables.js";

// The organization-bound JobContext (exceptions-register row 24; ADR 0005 amendment of 2026-11-02, built in orgs-and-invites stop 4a).
// Think of a courier's day pass: the front desk (the job layer) checks that the floor exists and writes its number on the pass, and
// nothing else: no name, no badge, no keys. Every door the courier may open (the job scope) checks the pass came from that desk.
//
//   Compile time: the type carries a brand, so a string or a hand-built object is a type error, and the lint rule
//   `authz:verified-context-cast` refuses a cast to it everywhere but this file.
//   Run time: every context issued here is frozen and recorded in a WeakSet nothing else can reach; `assertJobContext` (used by
//   `withJob`) refuses any object not in it: a forged literal, a cast value, a spread COPY, null, undefined, a VerifiedContext.
//
// What it carries: `organizationId` and nothing else. No user and no role (ADR 0005 rule 4: the action was authorized when it was
// accepted; a job that must act as a person asks `memberships.verifyActor` again at run time, ADR 0014 D15). Who may issue one: this
// file defines `issueJobContext`, database.ts runs it in a transaction, and the worker of the job layer is its one caller (a scan in
// tools holds those three files).

declare const jobBound: unique symbol;

/** Proof that the job layer found this organization when the job started. Nothing about a person. */
export type JobContext = Readonly<{ organizationId: string }> & { readonly [jobBound]: true };

/** Every job context this module has issued. Module-private: no export reaches it. */
const issued = new WeakSet<object>();

/**
 * The ONLY code that builds a JobContext. The organization id comes from a job payload (validated as a uuid by the queue's schema),
 * so it is never trusted: the row is read, and a missing organization (deleted, or an id that names nothing) returns null, which the
 * worker treats as a no-op. The context is built from the ROW, not from the argument.
 */
export async function issueJobContext(tx: Tx, organizationId: string): Promise<JobContext | null> {
  if (!isUuid(organizationId)) return null;
  const [row] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  if (row === undefined) return null;
  const context = Object.freeze({ organizationId: row.id }) as JobContext;
  issued.add(context);
  return context;
}

/** Throws unless `context` is an object that `issueJobContext` issued. Called before a connection is taken. */
export function assertJobContext(context: unknown): asserts context is JobContext {
  if (typeof context !== "object" || context === null || !issued.has(context)) {
    throw new Error(
      "the job scope needs a context issued by the job layer: a missing, forged, cast or copied object is refused",
    );
  }
}
