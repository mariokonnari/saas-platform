import { screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { expect } from "vitest";
import { setup } from "../../support/dom.js";
import type { Criterion } from "../criterion.js";

// Menu criteria (brief, "Sub-step d2"). The subject is a menu button "Actions" with the items Edit,
// Duplicate, Archive (disabled) and Delete, ids edit, duplicate, archive and delete. `calls` records the
// ids passed to onAction, in order.

export interface MenuSubject {
  element: ReactElement;
  calls: string[];
}

const activeText = () => document.activeElement?.textContent ?? "";

async function focused({ element, calls }: MenuSubject) {
  calls.length = 0;
  const ui = setup(element);
  await ui.user.tab();
  const button = screen.getByRole("button", { name: "Actions" });
  expect(document.activeElement).toBe(button);
  return { ...ui, button };
}

async function opened(subject: MenuSubject) {
  const ui = await focused(subject);
  await ui.user.keyboard("{Enter}");
  await screen.findByRole("menu");
  await waitFor(() => expect(activeText()).toBe("Edit"));
  return { ...ui, button: ui.button };
}

export const menuCriteria: Criterion<MenuSubject>[] = [
  {
    // DEVIATION from the committed criterion "aria-haspopup=menu" (finding F-M1): React Aria writes
    // aria-haspopup="true", which WAI-ARIA 1.1 defines as a synonym of "menu". The check accepts exactly
    // those two values, so a trigger with no aria-haspopup at all (the naive menu) still fails.
    name: "has a button with aria-haspopup (menu, or its synonym true) and aria-expanded",
    async run(subject) {
      const { button } = await focused(subject);
      expect(["menu", "true"]).toContain(button.getAttribute("aria-haspopup"));
      expect(button.getAttribute("aria-expanded")).toBe("false");
    },
  },
  {
    name: "opens as a menu of menuitems",
    async run(subject) {
      await opened(subject);
      expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
        "Edit",
        "Duplicate",
        "Archive",
        "Delete",
      ]);
    },
  },
  {
    name: "moves with the arrow keys and skips a disabled item",
    async run(subject) {
      const ui = await opened(subject);
      await ui.user.keyboard("{ArrowDown}");
      expect(activeText()).toBe("Duplicate");
      await ui.user.keyboard("{ArrowDown}");
      expect(activeText()).toBe("Delete");
      await ui.user.keyboard("{ArrowUp}");
      expect(activeText()).toBe("Duplicate");
    },
  },
  {
    name: "jumps with typeahead",
    async run(subject) {
      const ui = await opened(subject);
      await ui.user.keyboard("del");
      expect(activeText()).toBe("Delete");
    },
  },
  {
    name: "fires onAction exactly once on Enter, and closes",
    async run(subject) {
      const ui = await opened(subject);
      await ui.user.keyboard("{ArrowDown}");
      await ui.user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(subject.calls).toEqual(["duplicate"]);
    },
  },
  {
    name: "returns focus to the button on Escape",
    async run(subject) {
      const { user, button } = await opened(subject);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(button));
    },
  },
  {
    name: "does nothing for a disabled item",
    async run(subject) {
      const ui = await opened(subject);
      const archive = screen.getByRole("menuitem", { name: "Archive" });
      expect(archive.getAttribute("aria-disabled")).toBe("true");
      await ui.user.click(archive);
      expect(subject.calls).toEqual([]);
    },
  },
];
