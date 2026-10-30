import { cleanup } from "@testing-library/react";

// A criterion of the spike (the table in the brief, "Sub-step d2"): a name and an async check that throws
// when the behaviour is missing. The same list runs against our wrapper (every criterion must pass) and
// against a naive hand-rolled version (exactly the listed criteria must fail), which is the negative
// control: a check that no naive version can fail would prove nothing. Only for jsdom test files.

export interface Criterion<Subject> {
  name: string;
  run: (subject: Subject) => Promise<void>;
}

/** The names of the criteria that fail for a subject, in the order of the list. */
export async function failingCriteria<Subject>(
  criteria: readonly Criterion<Subject>[],
  subject: Subject,
): Promise<string[]> {
  const failing: string[] = [];
  for (const criterion of criteria) {
    try {
      await criterion.run(subject);
    } catch {
      failing.push(criterion.name);
    } finally {
      cleanup();
    }
  }
  return failing;
}
