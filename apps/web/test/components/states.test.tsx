// @vitest-environment jsdom
import { screen, within } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Components } from "../../src/design-page/Components.js";
import { setup } from "../support/dom.js";

// Every own component in every state on /design (step d3c). The page lists the states; this test lists them
// again, so a state that is dropped from the page fails here, and a new one has to be added on purpose.

const BUTTON_STATES = [
  "Default",
  "Hover",
  "Pressed",
  "Focus-visible",
  "Disabled, with its reason",
  "Loading",
];

/** The samples under a heading: the caption of each, and its list item. */
function samplesUnder(name: string): Map<string, HTMLElement> {
  const heading = screen.getByRole("heading", { name });
  const items = [...heading.parentElement!.querySelectorAll<HTMLElement>("li")];
  return new Map(items.map((item) => [item.querySelector("span")!.textContent ?? "", item]));
}
const control = (item: HTMLElement) => item.querySelector<HTMLElement>("button, input")!;

describe("Button, in every variant and every state", () => {
  for (const [name, reasonWords] of [
    ["Primary", "Nothing has changed yet."],
    ["Secondary", "There is nothing to cancel."],
    ["Danger", "Only an owner can delete a project."],
    ["Ghost", "The guide is not published yet."],
  ] as const) {
    it(`${name}: the six states are all there, each in the way it is shown`, () => {
      setup(<Components />);
      const samples = samplesUnder(name);
      expect([...samples.keys()]).toEqual(BUTTON_STATES);
      const attr = (state: string, attribute: string) =>
        control(samples.get(state)!).hasAttribute(attribute);

      expect(attr("Hover", "data-hovered")).toBe(true);
      expect(attr("Pressed", "data-pressed")).toBe(true);
      expect(attr("Focus-visible", "data-focus-visible")).toBe(true);
      for (const attribute of ["data-hovered", "data-pressed", "data-focus-visible"]) {
        expect(attr("Default", attribute), `Default has ${attribute}`).toBe(false);
      }
      const rest = control(samples.get("Default")!) as HTMLButtonElement;
      expect([rest.disabled, rest.getAttribute("aria-busy")]).toEqual([false, null]);

      const disabled = control(samples.get("Disabled, with its reason")!) as HTMLButtonElement;
      expect(disabled.disabled).toBe(true);
      expect(within(samples.get("Disabled, with its reason")!).getByText(reasonWords)).toBeTruthy();

      const loading = control(samples.get("Loading")!);
      expect(loading.getAttribute("aria-busy")).toBe("true");
      expect(loading.querySelector("svg")!.getAttribute("class")).toContain("animate-spin");
    });
  }

  it("one example with a leading icon", () => {
    setup(<Components />);
    expect([...samplesUnder("With an icon").keys()]).toEqual([
      "Leading icon, hidden from screen readers",
    ]);
  });
});

describe("Input, in every state", () => {
  it("default with a hint, focus-visible, invalid with its message, disabled with its reason, required", () => {
    setup(<Components />);
    const samples = samplesUnder("Input");
    expect([...samples.keys()]).toEqual([
      "Default, with a hint",
      "Focus-visible",
      "Invalid, with its message",
      "Disabled, with its reason",
      "Required",
    ]);
    const input = (state: string) => control(samples.get(state)!) as HTMLInputElement;
    expect(
      within(samples.get("Default, with a hint")!).getByText("Shown in the sidebar."),
    ).toBeTruthy();
    expect(input("Default, with a hint").getAttribute("aria-invalid")).toBeNull();
    expect(input("Focus-visible").hasAttribute("data-focus-visible")).toBe(true);
    expect(input("Invalid, with its message").getAttribute("aria-invalid")).toBe("true");
    expect(
      within(samples.get("Invalid, with its message")!).getByText(
        "Enter an address like name@example.com.",
      ),
    ).toBeTruthy();
    expect(input("Disabled, with its reason").disabled).toBe(true);
    expect(
      within(samples.get("Disabled, with its reason")!).getByText("Only an owner can change it."),
    ).toBeTruthy();
    expect(input("Required").required).toBe(true);
  });
});

describe("Card, Badge and Table", () => {
  it("two cards, three badges that each say their status, and a table", () => {
    setup(<Components />);
    expect([...samplesUnder("Card").keys()]).toEqual(["With a title", "With a footer action"]);
    expect(screen.getByRole("group", { name: "Plan" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Invite a teammate" })).toBeTruthy();
    expect([...samplesUnder("Badge").keys()]).toEqual(["Neutral", "Accent", "Danger"]);
    for (const word of ["Draft", "Active", "Payment failed"]) {
      expect(screen.getByText(word)).toBeTruthy();
    }
    expect(screen.getByRole("table", { name: "Team members and their seats" })).toBeTruthy();
  });
});

describe("the frozen states belong to the page, not to the components", () => {
  it("no component sets data-hovered, data-pressed or data-focus-visible itself", () => {
    const dir = path.join(import.meta.dirname, "../../src/components");
    const own = ["button", "input", "card", "badge", "table", "icon"].map((name) =>
      readFileSync(path.join(dir, `${name}.tsx`), "utf8"),
    );
    expect(readdirSync(dir).length).toBeGreaterThan(8);
    for (const source of own) {
      expect(source).not.toMatch(/data-(hovered|pressed|focus-visible)\s*=/);
    }
  });
});
