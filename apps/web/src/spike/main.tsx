import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppDialog } from "../components/dialog.js";
import { AppMenu } from "../components/menu.js";
import { AppSelect } from "../components/select.js";
import { AppTabs } from "../components/tabs.js";
import { createToastQueue, ToastRegion } from "../components/toast.js";
import { AppTooltip } from "../components/tooltip.js";
import "../styles/index.css";

// The dev-only spike page (step d2): the six wrappers on one page, for the owner's real-browser keyboard
// and screen-reader check. It is NOT part of the production build: Vite builds only index.html, and
// test/spike/build-exclusion.test.ts builds the app and scans the output for this marker. Deleted or
// replaced by the /design page in step d3.
export const SPIKE_PAGE_MARKER = "spike-page-marker-5d1c9e";

const toasts = createToastQueue();

const checklist = [
  "Tab goes through every control once, in reading order, and the focus ring is always visible.",
  "Dialog: Enter or Space opens it, focus moves inside, Tab cycles inside, Escape closes, focus returns to the button.",
  "Select and menu: Enter, Space or the Down arrow opens; arrows, Home, End and typing a letter move; Enter chooses; Escape closes.",
  "Tooltip: it appears when the button gets keyboard focus, and Escape hides it.",
  "Tabs: the arrow keys move between tabs; Tab leaves the tab list.",
  "Toast: press the button. With a screen reader on, the message should be spoken. Hover or focus the toast and it stays; F6 moves to it.",
];

function Spike() {
  return (
    <main
      data-spike={SPIKE_PAGE_MARKER}
      className="mx-auto flex max-w-page flex-col gap-8 px-4 py-12"
    >
      <header className="flex flex-col gap-2">
        <h1 className="text-display">React Aria spike</h1>
        <p className="text-body text-muted">
          Dev only. Check each line with the keyboard, then with a screen reader (Narrator on
          Windows: Win+Ctrl+Enter).
        </p>
        <ol className="flex list-decimal flex-col gap-1 pl-6 text-small text-muted">
          {checklist.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ol>
      </header>

      <section className="flex flex-col gap-3" aria-labelledby="dialog-heading">
        <h2 id="dialog-heading" className="text-heading-sm">
          Dialog
        </h2>
        <div className="flex gap-2">
          <AppDialog triggerLabel="Open dialog" title="Rename project?">
            Nothing is saved on this page.
          </AppDialog>
          <AppDialog triggerLabel="Delete project" title="Delete project?" destructive>
            A destructive dialog does not close when you click outside it.
          </AppDialog>
        </div>
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="pickers-heading">
        <h2 id="pickers-heading" className="text-heading-sm">
          Select, menu and tooltip
        </h2>
        <div className="flex flex-wrap items-end gap-4">
          <AppSelect
            label="Fruit"
            name="fruit"
            placeholder="Choose a fruit"
            options={[
              { id: "apple", label: "Apple" },
              { id: "banana", label: "Banana" },
              { id: "cherry", label: "Cherry" },
              { id: "dragonfruit", label: "Dragonfruit", isDisabled: true },
            ]}
          />
          <AppMenu
            label="Actions"
            actions={[
              { id: "edit", label: "Edit" },
              { id: "duplicate", label: "Duplicate" },
              { id: "archive", label: "Archive", isDisabled: true },
              { id: "delete", label: "Delete" },
            ]}
            onAction={(id) => toasts.add({ title: `Action: ${id}` })}
          />
          <AppTooltip triggerLabel="Save" text="Save the draft" />
        </div>
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="tabs-heading">
        <h2 id="tabs-heading" className="text-heading-sm">
          Tabs
        </h2>
        <AppTabs
          label="Settings"
          tabs={[
            { id: "overview", title: "Overview", content: "Overview content" },
            { id: "billing", title: "Billing", content: "Billing content" },
            { id: "members", title: "Members", content: "Members content" },
          ]}
        />
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="toast-heading">
        <h2 id="toast-heading" className="text-heading-sm">
          Toast
        </h2>
        <button
          type="button"
          className="w-fit rounded-control border border-control-border px-3 py-2 text-body font-medium hover:bg-text/6 active:bg-text/10"
          onClick={() =>
            toasts.add({ title: "Project saved", description: "Everything is up to date." })
          }
        >
          Show a toast
        </button>
      </section>

      <ToastRegion queue={toasts} />
    </main>
  );
}

const container = document.getElementById("root");
if (container === null) throw new Error("the page has no #root element");
createRoot(container).render(
  <StrictMode>
    <Spike />
  </StrictMode>,
);
