import { screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { expect } from "vitest";
import { setup } from "../../support/dom.js";
import type { Criterion } from "../criterion.js";

// Tabs criteria (brief, "Sub-step d2"). The subject is a button "Before", a tab list named "Settings" with
// the tabs Overview, Billing and Members (panels "Overview content", ...), and a button "After".

const tab = (name: string) => screen.getByRole("tab", { name });

export const tabsCriteria: Criterion<ReactElement>[] = [
  {
    name: "has tablist, tab and tabpanel roles",
    async run(subject) {
      setup(subject);
      expect(screen.getByRole("tablist", { name: "Settings" })).toBeTruthy();
      expect(screen.getAllByRole("tab").map((item) => item.textContent)).toEqual([
        "Overview",
        "Billing",
        "Members",
      ]);
      expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    },
  },
  {
    name: "aria-selected follows the selection",
    async run(subject) {
      const { user } = setup(subject);
      expect(tab("Overview").getAttribute("aria-selected")).toBe("true");
      await user.click(tab("Billing"));
      expect(tab("Billing").getAttribute("aria-selected")).toBe("true");
      expect(tab("Overview").getAttribute("aria-selected")).toBe("false");
      expect(screen.getByRole("tabpanel").textContent).toBe("Billing content");
    },
  },
  {
    name: "uses a roving tabindex",
    async run(subject) {
      const { user } = setup(subject);
      expect(tab("Overview").tabIndex).toBe(0);
      expect(tab("Billing").tabIndex).toBe(-1);
      expect(tab("Members").tabIndex).toBe(-1);
      await user.tab();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Before" }));
      await user.tab();
      expect(document.activeElement).toBe(tab("Overview"));
      await user.tab();
      expect(document.activeElement).not.toBe(tab("Billing"));
      expect(document.activeElement).not.toBe(tab("Members"));
    },
  },
  {
    name: "moves with the arrow keys, Home and End",
    async run(subject) {
      const { user } = setup(subject);
      tab("Overview").focus();
      await user.keyboard("{ArrowRight}");
      expect(document.activeElement).toBe(tab("Billing"));
      await user.keyboard("{End}");
      expect(document.activeElement).toBe(tab("Members"));
      await user.keyboard("{ArrowLeft}");
      expect(document.activeElement).toBe(tab("Billing"));
      await user.keyboard("{Home}");
      expect(document.activeElement).toBe(tab("Overview"));
    },
  },
  {
    name: "makes only the selected panel reachable",
    async run(subject) {
      setup(subject);
      expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
      expect(screen.getByRole("tabpanel").textContent).toBe("Overview content");
      expect(screen.queryByText("Billing content")).toBeNull();
      expect(screen.queryByText("Members content")).toBeNull();
    },
  },
];
