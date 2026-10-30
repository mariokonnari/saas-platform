// @vitest-environment jsdom
import { AppTabs } from "../../src/components/tabs.js";
import { setup } from "../support/dom.js";
import { tabsCriteria } from "./criteria/tabs.js";
import { NaiveTabs } from "./naive/naive-tabs.js";
import { axeChecks, spikeSuite } from "./suite.js";

const tabs = [
  { id: "overview", title: "Overview", content: "Overview content" },
  { id: "billing", title: "Billing", content: "Billing content" },
  { id: "members", title: "Members", content: "Members content" },
] as const;

const around = (inner: React.ReactNode) => (
  <>
    <button type="button">Before</button>
    {inner}
    <button type="button">After</button>
  </>
);

const wrapper = around(<AppTabs label="Settings" tabs={tabs} />);

spikeSuite({
  component: "Tabs",
  criteria: tabsCriteria,
  wrapper,
  naive: around(<NaiveTabs tabs={tabs} />),
  naiveFails: [
    "has tablist, tab and tabpanel roles",
    "aria-selected follows the selection",
    "uses a roving tabindex",
    "moves with the arrow keys, Home and End",
    "makes only the selected panel reachable",
  ],
});

axeChecks({
  component: "Tabs",
  render: async () => {
    setup(wrapper);
  },
});
