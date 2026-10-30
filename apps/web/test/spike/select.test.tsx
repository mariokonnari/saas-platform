// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { AppSelect } from "../../src/components/select.js";
import { setup } from "../support/dom.js";
import { FRUIT_FORM_ID, selectCriteria } from "./criteria/select.js";
import { NaiveSelect } from "./naive/naive-select.js";
import { axeChecks, spikeSuite } from "./suite.js";

const options = [
  { id: "apple", label: "Apple" },
  { id: "banana", label: "Banana" },
  { id: "cherry", label: "Cherry" },
  { id: "dragonfruit", label: "Dragonfruit" },
] as const;

const wrapper = (
  <form id={FRUIT_FORM_ID}>
    <AppSelect label="Fruit" name="fruit" placeholder="Choose a fruit" options={options} />
  </form>
);
const naive = (
  <form id={FRUIT_FORM_ID}>
    <NaiveSelect label="Fruit" placeholder="Choose a fruit" options={options} />
  </form>
);

spikeSuite({
  component: "Select",
  criteria: selectCriteria,
  wrapper,
  naive,
  naiveFails: [
    "has a button with aria-haspopup=listbox and aria-expanded",
    "opens with Enter, Space and ArrowDown",
    "exposes a listbox of options with aria-selected",
    "moves with the arrow keys, Home and End",
    "jumps with typeahead",
    "ignores a letter that matches nothing",
    "selects with Enter, closes and returns focus to the button",
    "closes on Escape and changes nothing",
    "submits the value through a hidden native select",
  ],
});

axeChecks({
  component: "Select",
  render: async () => {
    const ui = setup(wrapper);
    await ui.user.click(screen.getByRole("button", { name: /fruit/i }));
    await screen.findByRole("listbox");
  },
});
