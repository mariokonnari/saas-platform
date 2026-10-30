import { screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { expect } from "vitest";
import { setup } from "../../support/dom.js";
import type { Criterion } from "../criterion.js";

// Dialog criteria (brief, "Sub-step d2"). The subject has a button "Outside" next to a trigger "Open dialog";
// the dialog is titled "Delete project?" and has a "Close" button. `destructive` is the alertdialog variant.

export interface DialogSubject {
  normal: ReactElement;
  destructive: ReactElement;
}

async function open(subject: ReactElement) {
  const ui = setup(subject);
  const trigger = screen.getByRole("button", { name: "Open dialog" });
  await ui.user.click(trigger);
  // The heading proves it opened; the role is a separate criterion, so a naive dialog can open and still fail it.
  await screen.findByText("Delete project?");
  return { ...ui, trigger };
}

async function dialogOf() {
  return screen.findByRole("dialog");
}

export const dialogCriteria: Criterion<DialogSubject>[] = [
  {
    name: "opens from its trigger",
    async run({ normal }) {
      await open(normal);
      expect(screen.getByText("Delete project?")).toBeTruthy();
    },
  },
  {
    name: "moves focus inside on open",
    async run({ normal }) {
      await open(normal);
      const dialog = await dialogOf();
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    },
  },
  {
    name: "keeps Tab and Shift+Tab inside",
    async run({ normal }) {
      const { user } = await open(normal);
      const dialog = await dialogOf();
      for (let press = 0; press < 6; press++) {
        await user.tab();
        expect(dialog.contains(document.activeElement), `Tab ${press + 1}`).toBe(true);
      }
      for (let press = 0; press < 6; press++) {
        await user.tab({ shift: true });
        expect(dialog.contains(document.activeElement), `Shift+Tab ${press + 1}`).toBe(true);
      }
    },
  },
  {
    name: "closes on Escape",
    async run({ normal }) {
      const { user } = await open(normal);
      await user.keyboard("{Escape}");
      // Closed means the heading is gone. Checking the role instead would pass for a dialog that has none.
      await waitFor(() => expect(screen.queryByText("Delete project?")).toBeNull());
    },
  },
  {
    name: "returns focus to the trigger",
    async run({ normal }) {
      const { user, trigger } = await open(normal);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByText("Delete project?")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    },
  },
  {
    name: "has role dialog named by its heading",
    async run({ normal }) {
      await open(normal);
      const dialog = await dialogOf();
      const labelledBy = dialog.getAttribute("aria-labelledby");
      expect(labelledBy, "aria-labelledby").toBeTruthy();
      expect(document.getElementById(labelledBy!)?.textContent).toBe("Delete project?");
      expect(within(dialog).getByRole("heading", { name: "Delete project?" })).toBeTruthy();
    },
  },
  {
    name: "makes the content outside inert",
    async run({ normal }) {
      await open(normal);
      // Role queries skip anything hidden from assistive technology, so a modal dialog hides the page.
      expect(screen.queryByRole("button", { name: "Outside" })).toBeNull();
    },
  },
  {
    name: "a destructive dialog is an alertdialog",
    async run({ destructive }) {
      const ui = setup(destructive);
      await ui.user.click(screen.getByRole("button", { name: "Open dialog" }));
      expect(await screen.findByRole("alertdialog")).toBeTruthy();
    },
  },
];
