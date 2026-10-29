// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { AppTooltip } from "../../src/components/tooltip.js";
import { setup } from "../support/dom.js";
import { tooltipCriteria } from "./criteria/tooltip.js";
import { NaiveTooltip } from "./naive/naive-tooltip.js";
import { axeChecks, spikeSuite } from "./suite.js";

const wrapper = <AppTooltip triggerLabel="Save" text="Save the draft" />;

spikeSuite({
  component: "Tooltip",
  criteria: tooltipCriteria,
  wrapper,
  naive: <NaiveTooltip triggerLabel="Save" text="Save the draft" />,
  naiveFails: [
    "shows on keyboard focus",
    "describes the trigger with aria-describedby",
    "dismisses on Escape without moving focus",
  ],
});

axeChecks({
  component: "Tooltip",
  render: async () => {
    const ui = setup(wrapper);
    await ui.user.tab();
    await screen.findByRole("tooltip");
  },
});
