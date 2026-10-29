// @vitest-environment jsdom
import { render } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { axeViolations } from "../support/axe.js";
import "../support/dom.js";

// Assumption 31 (axe runs in a component test with our setup) needs a control: the same call must find a
// real violation, or "no violations" in the component tests means nothing.

describe("axe in jsdom can fail", () => {
  it("finds a button with no accessible name", async () => {
    render(<button type="button" />);
    expect((await axeViolations()).map((violation) => violation.id)).toContain("button-name");
  });

  it("finds an image with no alternative text", async () => {
    render(<img src="data:," />);
    expect((await axeViolations()).map((violation) => violation.id)).toContain("image-alt");
  });

  it("finds a form field with no label", async () => {
    render(<input type="text" />);
    expect((await axeViolations()).map((violation) => violation.id)).toContain("label");
  });

  it("finds nothing in clean markup", async () => {
    render(
      <main>
        <h1>Title</h1>
        <button type="button">Save</button>
      </main>,
    );
    expect(await axeViolations()).toEqual([]);
  });

  it("cannot judge colour contrast in jsdom: with the rule ON it reports no violation and no pass (known gap, note N97)", async () => {
    render(<p style={{ color: "#fafafa", background: "#ffffff" }}>Pale text</p>);
    const result = await axe.run(document.body, { runOnly: ["color-contrast"] });
    // Pale grey on white is about 1.04:1 and a browser would flag it. jsdom has no layout, so axe cannot
    // measure it: the rule is neither violated nor passed. That is why the token contrast test exists.
    expect(result.violations).toEqual([]);
    expect(result.passes).toEqual([]);
  });
});
