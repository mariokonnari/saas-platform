import axe from "axe-core";

// Assumption 31: axe can run in a component test. In jsdom the `color-contrast` rule cannot run (it needs
// layout and computed colours), so it is switched off here and the token contrast test covers colour. The
// `region` rule is a whole-page rule and is switched off for a fragment. A real-browser run with
// colour-contrast is the known gap recorded for the auth step (note N97).

export interface Violation {
  id: string;
  impact: string | null | undefined;
  nodes: number;
}

export async function axeViolations(root: Element = document.body): Promise<Violation[]> {
  const result = await axe.run(root, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  return result.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    nodes: violation.nodes.length,
  }));
}
