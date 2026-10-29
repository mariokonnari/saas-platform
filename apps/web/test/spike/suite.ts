import { describe, expect, it } from "vitest";
import { axeViolations } from "../support/axe.js";
import { failingCriteria, type Criterion } from "./criterion.js";

export const NAIVE_CONTROL_TIMEOUT_MS = 90_000;
// A criterion drives a real keyboard through user-event; the slowest takes about a second locally, and a
// CI runner can be several times slower, so none runs under the 5 s default.
export const CRITERION_TIMEOUT_MS = 30_000;

/**
 * The spike's standard shape for one component: every criterion passes for our wrapper, one by one, and
 * exactly the listed criteria fail for the naive version (the negative control). `naiveFails` is written by
 * hand, not computed, so a naive version that starts to pass something is noticed too.
 */
export function spikeSuite<Subject>(options: {
  component: string;
  criteria: readonly Criterion<Subject>[];
  wrapper: Subject;
  naive: Subject;
  naiveFails: readonly string[];
}) {
  const { component, criteria, wrapper, naive, naiveFails } = options;

  describe(`${component}: our wrapper meets every criterion`, () => {
    it.each(criteria.map((criterion) => criterion.name))(
      "%s",
      async (name) => {
        const criterion = criteria.find((candidate) => candidate.name === name)!;
        await criterion.run(wrapper);
      },
      CRITERION_TIMEOUT_MS,
    );
  });

  describe(`${component}: negative control, a naive hand-rolled version`, () => {
    // Every criterion that fails waits for something that never appears (about a second each in
    // Testing Library), so this test is slow on purpose and gets a timeout that says so.
    it(
      "fails exactly the listed criteria",
      async () => {
        expect(await failingCriteria(criteria, naive)).toEqual([...naiveFails]);
      },
      NAIVE_CONTROL_TIMEOUT_MS,
    );

    it("every listed criterion exists", () => {
      const names = criteria.map((criterion) => criterion.name);
      expect(naiveFails.filter((name) => !names.includes(name))).toEqual([]);
    });
  });
}

/** axe finds nothing in a rendered state of our wrapper. The control that axe can find something is in axe.test.tsx. */
export function axeChecks(options: { component: string; render: () => Promise<void> }) {
  describe(`${options.component}: axe in jsdom (assumption 31)`, () => {
    it("finds no violation in the open state of our wrapper", async () => {
      await options.render();
      expect(await axeViolations()).toEqual([]);
    });
  });
}
