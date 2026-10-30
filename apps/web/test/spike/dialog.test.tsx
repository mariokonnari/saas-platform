// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { AppDialog } from "../../src/components/dialog.js";
import { setup } from "../support/dom.js";
import { dialogCriteria, type DialogSubject } from "./criteria/dialog.js";
import { NaiveDialog } from "./naive/naive-dialog.js";
import { axeChecks, spikeSuite } from "./suite.js";

const page = (dialog: React.ReactNode) => (
  <>
    <button type="button">Outside</button>
    {dialog}
  </>
);

const wrapper: DialogSubject = {
  normal: page(
    <AppDialog triggerLabel="Open dialog" title="Delete project?">
      This cannot be undone.
    </AppDialog>,
  ),
  destructive: page(
    <AppDialog triggerLabel="Open dialog" title="Delete project?" destructive>
      This cannot be undone.
    </AppDialog>,
  ),
};

const naive: DialogSubject = {
  normal: page(<NaiveDialog title="Delete project?">This cannot be undone.</NaiveDialog>),
  destructive: page(<NaiveDialog title="Delete project?">This cannot be undone.</NaiveDialog>),
};

spikeSuite({
  component: "Dialog",
  criteria: dialogCriteria,
  wrapper,
  naive,
  naiveFails: [
    "moves focus inside on open",
    "keeps Tab and Shift+Tab inside",
    "closes on Escape",
    "returns focus to the trigger",
    "has role dialog named by its heading",
    "makes the content outside inert",
    "a destructive dialog is an alertdialog",
  ],
});

axeChecks({
  component: "Dialog",
  render: async () => {
    const ui = setup(wrapper.normal);
    await ui.user.click(screen.getByRole("button", { name: "Open dialog" }));
    await screen.findByRole("dialog");
  },
});
