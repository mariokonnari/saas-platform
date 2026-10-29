import { useState } from "react";
import { Button } from "../components/button.js";
import {
  itemClass,
  modalClass,
  popoverClass,
  scrimClass,
  tabClass,
  toastClass,
  toastDismissClass,
  tooltipClass,
} from "../components/classes.js";
import { AppDialog } from "../components/dialog.js";
import { AppMenu } from "../components/menu.js";
import { AppSelect } from "../components/select.js";
import { AppTabs } from "../components/tabs.js";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/table.js";
import { createToastQueue, ToastRegion } from "../components/toast.js";
import { AppTooltip } from "../components/tooltip.js";
import { formatRatio } from "../design/contrast.js";
import { scrimCandidates, scrimPercent } from "../design/scrim.js";
import { Sample, Samples } from "./Sample.js";
import { Section } from "./Section.js";

// The wrappers over React Aria, and our own toast, on one page (step d4a). The live samples are the real
// components from src/components: open them, use the keyboard, and try a screen reader. A state that needs a
// pointer or a key to appear (a hovered option, a pressed tab) is also drawn static with the classes the live
// component uses and the attribute that its state variant matches, set by hand (design principles R21).

export const MANUAL_CHECKLIST = [
  "Tab goes through every control once, in reading order, and the focus ring is always visible.",
  "Dialog: Enter or Space opens it, focus moves inside (to Cancel in the alert dialog, the safe choice), Tab cycles inside, Escape closes, focus returns to the button. The alert dialog does not close on a click outside.",
  "Select and menu: Enter, Space or the Down arrow opens; arrows, Home, End and typing a letter move; Enter chooses; Escape closes.",
  "Tooltip: it appears when the button gets keyboard focus, and Escape hides it.",
  "Tabs: the arrow keys move between tabs; Tab leaves the tab list.",
  "Toast: press a button. With a screen reader on, the message should be spoken. Hover or focus the toast and it stays; F6 moves to it; Escape closes it.",
];

const PLANS = [
  { id: "free", label: "Free" },
  { id: "team", label: "Team" },
  { id: "business", label: "Business" },
  { id: "enterprise", label: "Enterprise", isDisabled: true },
];

function Live({ toasts }: { toasts: ReturnType<typeof createToastQueue> }) {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">Dialog</h3>
        <Samples>
          <Sample label="Dialog: Escape or a click outside closes it">
            <AppDialog
              triggerLabel="Rename project"
              title="Rename project?"
              closeLabel="Cancel"
              confirm={{
                label: "Rename",
                onConfirm: () => toasts.add({ title: "Project renamed" }),
              }}
            >
              Nothing is saved on this page.
            </AppDialog>
          </Sample>
          <Sample label="Alert dialog, destructive: a click outside does not close it">
            <AppDialog
              destructive
              triggerLabel="Delete project"
              title="Delete project?"
              closeLabel="Cancel"
              confirm={{
                label: "Delete project",
                onConfirm: () => toasts.add({ title: "Project deleted" }),
              }}
            >
              This cannot be undone.
            </AppDialog>
          </Sample>
          <Sample label="Information only, with a close button">
            <AppDialog triggerLabel="What is a project?" title="Projects">
              A project groups the work of one team.
            </AppDialog>
          </Sample>
        </Samples>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">Select</h3>
        <Samples>
          <Sample label="Closed, with a placeholder">
            <AppSelect label="Plan" placeholder="Choose a plan" options={PLANS} />
          </Sample>
          <Sample label="Closed, with a value">
            <AppSelect label="Current plan" defaultSelectedKey="team" options={PLANS} />
          </Sample>
        </Samples>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">Menu</h3>
        <Samples>
          <Sample label="Opens on Enter, Space or Down; one item is disabled">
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
          </Sample>
        </Samples>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">Tabs</h3>
        <AppTabs
          label="Settings"
          tabs={[
            { id: "overview", title: "Overview", content: "Overview content" },
            { id: "billing", title: "Billing", content: "Billing content" },
            { id: "members", title: "Members", content: "Members content" },
          ]}
        />
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">Tooltip</h3>
        <Samples>
          <Sample label="Shows on keyboard focus; Escape hides it">
            <AppTooltip triggerLabel="Save" text="Save the draft" />
          </Sample>
        </Samples>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">Toast</h3>
        <Samples>
          <Sample label="Closes by itself after five seconds">
            <Button
              onClick={() =>
                toasts.add({ title: "Project saved", description: "Everything is up to date." })
              }
            >
              Show a toast
            </Button>
          </Sample>
          <Sample label="Stays until it is dismissed">
            <Button
              onClick={() =>
                toasts.add(
                  { title: "Export ready", description: "Dismiss it when you are done." },
                  { timeout: 0 },
                )
              }
            >
              Show a toast that stays
            </Button>
          </Sample>
        </Samples>
      </div>
    </div>
  );
}

/** A state that needs a pointer or a key, drawn static. */
function StaticStates() {
  return (
    <div className="flex flex-col gap-4">
      <h3 className="text-heading-sm">States that need a pointer or a key</h3>
      <p className="text-small text-muted">
        Static previews: the classes the live components use, with the state attribute set by hand.
        They are not interactive.
      </p>
      <Samples>
        <Sample label="Options and menu items">
          <ul aria-label="Option and menu item states, static preview" className={popoverClass}>
            <li className={itemClass}>Default</li>
            <li className={itemClass} data-hovered="true">
              Hovered
            </li>
            <li className={itemClass} data-focused="true">
              Focused
            </li>
            <li className={itemClass} data-pressed="true">
              Pressed
            </li>
            <li className={itemClass} data-selected="true">
              Selected
            </li>
            <li className={itemClass} data-disabled="true">
              Disabled
            </li>
          </ul>
        </Sample>
        <Sample label="Tooltip">
          <div className={tooltipClass}>Save the draft</div>
        </Sample>
        <Sample label="Toast">
          <div className={toastClass}>
            <div className="flex flex-col gap-1">
              <p className="text-body font-medium">Project saved</p>
              <p className="text-small text-muted">Everything is up to date.</p>
            </div>
            <span className={toastDismissClass}>Dismiss</span>
          </div>
        </Sample>
      </Samples>
      <ul className="grid grid-cols-1 gap-4">
        <Sample label="Tabs">
          <div
            role="group"
            aria-label="Tab states, static preview"
            className="flex flex-wrap gap-1 border-b border-hairline"
          >
            <span className={tabClass}>Default</span>
            <span className={tabClass} data-hovered="true">
              Hovered
            </span>
            <span className={tabClass} data-pressed="true">
              Pressed
            </span>
            <span className={tabClass} data-selected="true">
              Selected
            </span>
            <span className={tabClass} data-disabled="true">
              Disabled
            </span>
          </div>
        </Sample>
      </ul>
    </div>
  );
}

/** The dialog scrim: the one in use, drawn behind a dialog, and what other opacities would give. */
function Scrim({ tokens }: { tokens: string }) {
  const current = scrimPercent(scrimClass);
  return (
    <div className="flex flex-col gap-4">
      <h3 className="text-heading-sm">Dialog scrim</h3>
      <p className="text-body text-muted">
        The scrim in use is {scrimClass}, a derived state. The preview draws it behind an alert
        dialog. The table says how far the dialog and its edge stand out from the dimmed page at
        other opacities. A stronger scrim would need a new derived state, which is a decision, so
        none is added.
      </p>
      <div
        inert
        role="group"
        aria-label="Dialog scrim preview, not interactive"
        className="relative overflow-hidden rounded-card border border-hairline bg-surface"
      >
        <div className="flex flex-col gap-2 p-6">
          <p className="text-heading-sm">Projects</p>
          <p className="text-body text-muted">
            Apollo, Borealis and Cygnus are active this quarter.
          </p>
          <p className="text-body text-muted">Three members have access to Apollo.</p>
        </div>
        <div className={`absolute inset-0 flex items-center justify-center p-6 ${scrimClass}`}>
          <div className={modalClass}>
            <div className="flex flex-col gap-4">
              <p className="text-heading-sm">Delete project?</p>
              <p className="text-body text-muted">This cannot be undone.</p>
              <div className="flex justify-end gap-2">
                <Button>Cancel</Button>
                <Button variant="danger">Delete</Button>
              </div>
            </div>
          </div>
        </div>
      </div>
      <Table caption="The dialog surface and its hairline edge against the dimmed page, by scrim opacity">
        <TableHead>
          <TableRow>
            <TableHeader scope="col">Scrim</TableHeader>
            <TableHeader scope="col">Dimmed page</TableHeader>
            <TableHeader scope="col" align="end">
              Dialog surface
            </TableHeader>
            <TableHeader scope="col" align="end">
              Hairline edge
            </TableHeader>
            <TableHeader scope="col">3:1 for the surface</TableHeader>
          </TableRow>
        </TableHead>
        <TableBody>
          {scrimCandidates(tokens).map((candidate) => (
            <TableRow key={candidate.percent}>
              <TableHeader scope="row">
                text at {candidate.percent}%{candidate.percent === current ? " (in use)" : ""}
              </TableHeader>
              <TableCell>{candidate.hex}</TableCell>
              <TableCell align="end">{formatRatio(candidate.surfaceRatio)}</TableCell>
              <TableCell align="end">{formatRatio(candidate.edgeRatio)}</TableCell>
              <TableCell>{candidate.meetsUi ? "Yes" : "No"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function Aria({ tokens }: { tokens: string }) {
  const [toasts] = useState(createToastQueue);
  return (
    <Section id="aria" title="Dialog, select, menu, tabs, tooltip and toast">
      <p className="text-body text-muted">
        The wrappers over React Aria, and our own toast. These are the live components: try them
        with the keyboard, then with a screen reader. Check each line:
      </p>
      <ol className="flex list-decimal flex-col gap-1 pl-6 text-small text-muted">
        {MANUAL_CHECKLIST.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ol>
      <Live toasts={toasts} />
      <StaticStates />
      <Scrim tokens={tokens} />
      <ToastRegion queue={toasts} />
    </Section>
  );
}
