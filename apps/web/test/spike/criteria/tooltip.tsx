import { screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { expect } from "vitest";
import { setup } from "../../support/dom.js";
import type { Criterion } from "../criterion.js";

// Tooltip criteria (brief, "Sub-step d2"). The subject is a button "Save" whose tooltip says
// "Save the draft". Hover timing (a warm-up delay) and touch are not covered: jsdom has no real pointer
// or timing model for them, so they are on the owner's manual keyboard and mouse check (finding F-J1).

async function focusTrigger(subject: ReactElement) {
  const ui = setup(subject);
  await ui.user.tab();
  const trigger = screen.getByRole("button", { name: "Save" });
  expect(document.activeElement).toBe(trigger);
  return { ...ui, trigger };
}

export const tooltipCriteria: Criterion<ReactElement>[] = [
  {
    name: "shows on keyboard focus",
    async run(subject) {
      await focusTrigger(subject);
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip.textContent).toBe("Save the draft");
    },
  },
  {
    name: "describes the trigger with aria-describedby",
    async run(subject) {
      const { trigger } = await focusTrigger(subject);
      const tooltip = await screen.findByRole("tooltip");
      const describedBy = trigger.getAttribute("aria-describedby");
      expect(describedBy, "aria-describedby").toBeTruthy();
      expect(describedBy!.split(" ")).toContain(tooltip.id);
    },
  },
  {
    name: "dismisses on Escape without moving focus",
    async run(subject) {
      const { user, trigger } = await focusTrigger(subject);
      await screen.findByRole("tooltip");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
      expect(document.activeElement).toBe(trigger);
    },
  },
];
