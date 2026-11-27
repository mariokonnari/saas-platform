import { stripComments } from "./db-scoped-layer.js";

// Exceptions-register row 24 (orgs-and-invites stop 4a): the organization-bound JobContext is "issued only by the job layer after it
// finds the organization". Three names carry that power, and this scan holds which shipped files may name each one:
//
//   issueJobContext   builds a context (job-context.ts defines it; database.ts runs it in a transaction; the worker calls that);
//   assertJobContext  the run-time check (job-context.ts defines it; database.ts's withJob calls it);
//   withJob           runs the job scope for a context (database.ts defines it; the worker is its one caller).
//
// No API, ops, core, shared or web file may name any of them, and no other file of packages/db either: a repository that issued its
// own context could scope a job to any organization. What it reads: every .ts and .tsx file under apps/<x>/src and packages/<x>/src,
// tests excluded, with the comments removed. What it reports: each name as a whole word, in any position (a named, aliased, namespace,
// computed-string, dynamic-import or require use). STATED LIMIT, as for verifyMembership: a name built at run time is not seen; the
// package's entry (which exports none of the three) and the lint rule against casting to the context are the second guard.

export const JOB_CONTEXT_POWERS: Readonly<Record<string, readonly string[]>> = {
  issueJobContext: [
    "packages/db/src/database.ts",
    "packages/db/src/jobs/job-context.ts",
    "packages/db/src/jobs/worker.ts",
  ],
  assertJobContext: ["packages/db/src/database.ts", "packages/db/src/jobs/job-context.ts"],
  withJob: ["packages/db/src/database.ts", "packages/db/src/jobs/worker.ts"],
};

export interface JobContextUse {
  file: string;
  line: number;
  name: string;
}

/** Every use of the three names in one file's source. `file` is repository-relative with forward slashes. */
export function jobContextUses(file: string, source: string): JobContextUse[] {
  const code = stripComments(source);
  const lineOf = (index: number) => code.slice(0, index).split("\n").length;
  return Object.keys(JOB_CONTEXT_POWERS).flatMap((name) =>
    [...code.matchAll(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "g"))].map((match) => ({
      file,
      line: lineOf(match.index),
      name,
    })),
  );
}

/** The uses outside the files allowed for their name. */
export function scanJobContextIssuers(
  files: readonly string[],
  read: (file: string) => string,
): { outside: JobContextUse[]; inside: JobContextUse[] } {
  const uses = files.flatMap((file) => jobContextUses(file, read(file)));
  const allowed = (use: JobContextUse) => JOB_CONTEXT_POWERS[use.name]!.includes(use.file);
  return { outside: uses.filter((use) => !allowed(use)), inside: uses.filter(allowed) };
}
