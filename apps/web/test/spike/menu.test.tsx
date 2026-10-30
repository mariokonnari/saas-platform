// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { AppMenu } from "../../src/components/menu.js";
import { setup } from "../support/dom.js";
import { menuCriteria, type MenuSubject } from "./criteria/menu.js";
import { NaiveMenu } from "./naive/naive-menu.js";
import { axeChecks, spikeSuite } from "./suite.js";

const actions = [
  { id: "edit", label: "Edit" },
  { id: "duplicate", label: "Duplicate" },
  { id: "archive", label: "Archive", isDisabled: true },
  { id: "delete", label: "Delete" },
] as const;

function subject(make: (onAction: (id: string) => void) => React.ReactElement): MenuSubject {
  const calls: string[] = [];
  return { calls, element: make((id) => calls.push(id)) };
}

const wrapper = subject((onAction) => (
  <AppMenu label="Actions" actions={actions} onAction={onAction} />
));
const naive = subject((onAction) => (
  <NaiveMenu label="Actions" actions={actions} onAction={onAction} />
));

spikeSuite({
  component: "Menu",
  criteria: menuCriteria,
  wrapper,
  naive,
  naiveFails: [
    "has a button with aria-haspopup (menu, or its synonym true) and aria-expanded",
    "opens as a menu of menuitems",
    "moves with the arrow keys and skips a disabled item",
    "jumps with typeahead",
    "fires onAction exactly once on Enter, and closes",
    "returns focus to the button on Escape",
    "does nothing for a disabled item",
  ],
});

axeChecks({
  component: "Menu",
  render: async () => {
    const ui = setup(wrapper.element);
    await ui.user.click(screen.getByRole("button", { name: "Actions" }));
    await screen.findByRole("menu");
  },
});
