import { useState, type ReactNode } from "react";

// The negative control for the dialog: what a developer writes without a library. It opens and closes with
// its buttons and shows a heading, and nothing else. It never traps focus, ignores Escape, does not
// return focus, has no role, and leaves the page behind it reachable.
export function NaiveDialog({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      {open ? (
        <div>
          <h2>{title}</h2>
          <div>{children}</div>
          <button type="button" onClick={() => setOpen(false)}>
            Close
          </button>
        </div>
      ) : null}
    </>
  );
}
