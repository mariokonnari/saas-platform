import { screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { expect } from "vitest";
import { setup } from "../../support/dom.js";
import type { Criterion } from "../criterion.js";

// Select criteria (brief, "Sub-step d2"). The subject is a form holding a select labelled "Fruit", with the
// field name `fruit` and the options Apple, Banana, Cherry and Dragonfruit (ids apple, banana, ...).

export const FRUIT_FORM_ID = "fruit-form";
const trigger = () => screen.getByRole("button", { name: /fruit/i });
const activeText = () => document.activeElement?.textContent ?? "";

async function focused(subject: ReactElement) {
  const ui = setup(subject);
  await ui.user.tab();
  expect(document.activeElement).toBe(trigger());
  return ui;
}

async function openWith(subject: ReactElement, key: string) {
  const ui = await focused(subject);
  await ui.user.keyboard(key);
  await screen.findByRole("listbox");
  return ui;
}

export const selectCriteria: Criterion<ReactElement>[] = [
  {
    name: "has a button with aria-haspopup=listbox and aria-expanded",
    async run(subject) {
      setup(subject);
      expect(trigger().getAttribute("aria-haspopup")).toBe("listbox");
      expect(trigger().getAttribute("aria-expanded")).toBe("false");
    },
  },
  {
    name: "opens with Enter, Space and ArrowDown",
    async run(subject) {
      const ui = await focused(subject);
      // Taken before opening: while the listbox is open the page behind it is hidden from role queries.
      const button = trigger();
      for (const key of ["{Enter}", " ", "{ArrowDown}"]) {
        await ui.user.keyboard(key);
        await screen.findByRole("listbox");
        expect(button.getAttribute("aria-expanded"), key).toBe("true");
        await ui.user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
        // Focus goes back to the button a moment after the listbox closes; the next key needs it there.
        await waitFor(() => expect(document.activeElement).toBe(button));
      }
    },
  },
  {
    name: "exposes a listbox of options with aria-selected",
    async run(subject) {
      await openWith(subject, "{Enter}");
      const options = screen.getAllByRole("option");
      expect(options.map((option) => option.textContent)).toEqual([
        "Apple",
        "Banana",
        "Cherry",
        "Dragonfruit",
      ]);
      for (const option of options) expect(option.hasAttribute("aria-selected")).toBe(true);
    },
  },
  {
    name: "moves with the arrow keys, Home and End",
    async run(subject) {
      const ui = await openWith(subject, "{Enter}");
      await waitFor(() => expect(activeText()).toBe("Apple"));
      await ui.user.keyboard("{ArrowDown}");
      expect(activeText()).toBe("Banana");
      await ui.user.keyboard("{End}");
      expect(activeText()).toBe("Dragonfruit");
      await ui.user.keyboard("{ArrowUp}");
      expect(activeText()).toBe("Cherry");
      await ui.user.keyboard("{Home}");
      expect(activeText()).toBe("Apple");
    },
  },
  {
    name: "jumps with typeahead",
    async run(subject) {
      const ui = await openWith(subject, "{Enter}");
      await waitFor(() => expect(activeText()).toBe("Apple"));
      await ui.user.keyboard("c");
      expect(activeText()).toBe("Cherry");
    },
  },
  {
    name: "ignores a letter that matches nothing",
    async run(subject) {
      const ui = await openWith(subject, "{Enter}");
      await waitFor(() => expect(activeText()).toBe("Apple"));
      await ui.user.keyboard("{ArrowDown}");
      expect(activeText()).toBe("Banana");
      await ui.user.keyboard("z");
      expect(activeText()).toBe("Banana");
    },
  },
  {
    name: "selects with Enter, closes and returns focus to the button",
    async run(subject) {
      const ui = await openWith(subject, "{Enter}");
      await waitFor(() => expect(activeText()).toBe("Apple"));
      await ui.user.keyboard("{ArrowDown}");
      await ui.user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(trigger()));
      expect(trigger().textContent).toContain("Banana");
    },
  },
  {
    name: "closes on Escape and changes nothing",
    async run(subject) {
      const ui = await openWith(subject, "{Enter}");
      await waitFor(() => expect(activeText()).toBe("Apple"));
      await ui.user.keyboard("{ArrowDown}");
      await ui.user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
      expect(trigger().textContent).toContain("Choose a fruit");
      await waitFor(() => expect(document.activeElement).toBe(trigger()));
    },
  },
  {
    name: "submits the value through a hidden native select",
    async run(subject) {
      const ui = await openWith(subject, "{Enter}");
      await waitFor(() => expect(activeText()).toBe("Apple"));
      await ui.user.keyboard("{ArrowDown}");
      await ui.user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
      const form = document.getElementById(FRUIT_FORM_ID) as HTMLFormElement;
      expect(new FormData(form).get("fruit")).toBe("banana");
    },
  },
];
