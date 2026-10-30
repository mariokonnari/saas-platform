import { useState } from "react";

// The negative control for tabs: a row of buttons that swaps text. Every button is in the tab order, there
// are no roles and no selected state for assistive technology, and the arrow keys do nothing.
export function NaiveTabs({
  tabs,
}: {
  tabs: readonly { id: string; title: string; content: string }[];
}) {
  const [selected, setSelected] = useState(tabs[0]!.id);
  return (
    <div>
      <div>
        {tabs.map((tab) => (
          <button key={tab.id} type="button" onClick={() => setSelected(tab.id)}>
            {tab.title}
          </button>
        ))}
      </div>
      <div>{tabs.find((tab) => tab.id === selected)?.content}</div>
    </div>
  );
}
