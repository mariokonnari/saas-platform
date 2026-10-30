import type { ReactNode } from "react";
import { Tab, TabList, TabPanel, Tabs } from "react-aria-components";
import { tabClass, tabListClass, tabPanelClass } from "./classes.js";

export interface TabItem {
  id: string;
  title: string;
  content: ReactNode;
}

export interface AppTabsProps {
  /** The accessible name of the tab list. */
  label: string;
  tabs: readonly TabItem[];
}

/** Tabs (React Aria): roving tabindex, arrow keys, Home and End, and only the selected panel reachable. */
export function AppTabs({ label, tabs }: AppTabsProps) {
  return (
    <Tabs>
      <TabList aria-label={label} className={tabListClass}>
        {tabs.map((tab) => (
          <Tab key={tab.id} id={tab.id} className={tabClass}>
            {tab.title}
          </Tab>
        ))}
      </TabList>
      {tabs.map((tab) => (
        <TabPanel key={tab.id} id={tab.id} className={tabPanelClass}>
          {tab.content}
        </TabPanel>
      ))}
    </Tabs>
  );
}
