import { useState } from "react";

// The negative control for the menu: a button that toggles a list of buttons. No roles, no arrow keys, no
// typeahead, no Escape and no focus return. Clicking an item works.
export function NaiveMenu({
  label,
  actions,
  onAction,
}: {
  label: string;
  actions: readonly { id: string; label: string; isDisabled?: boolean }[];
  onAction: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open ? (
        <ul>
          {actions.map((action) => (
            <li key={action.id}>
              <button
                type="button"
                disabled={action.isDisabled ?? false}
                onClick={() => {
                  onAction(action.id);
                  setOpen(false);
                }}
              >
                {action.label}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
