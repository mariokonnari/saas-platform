import { expect } from "vitest";
import { axeViolations } from "./axe.js";
import { renderedPairProblems } from "./rendered-pairs.js";

// The checks every screen of stop 7a gets, in jsdom: axe finds nothing (colour contrast is off in jsdom: the token test and the
// rendered-pair check cover colour, and the real-browser pass is stop 8), every colour combination the screen renders is a classified
// pair, and, as the CONTROL, the same axe run on the same page must report an unlabelled input added to it, so a clean result cannot
// come from axe looking at nothing.

export async function expectAccessibleScreen(root: Element = document.body): Promise<void> {
  expect(await axeViolations(root)).toEqual([]);
  expect(renderedPairProblems(root)).toEqual([]);

  const main = root.querySelector("main");
  expect(main).not.toBeNull();
  const probe = document.createElement("input");
  probe.type = "text";
  main?.append(probe);
  try {
    const ids = (await axeViolations(root)).map((violation) => violation.id);
    expect(ids).toContain("label");
  } finally {
    probe.remove();
  }
}
