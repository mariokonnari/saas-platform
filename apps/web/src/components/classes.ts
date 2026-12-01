// The class lists of the React Aria wrappers, in one place. Every class names a semantic token, a scale
// step or a named utility; the d1 lint rules read this file like any other (no colour, no bracket).
//
// React Aria marks a state with a data attribute, and Tailwind 4's native `data-<name>:` variant styles
// it with no plugin and no brackets: `data-selected:` is `&[data-selected]`. test/spike/state-styling.test.ts
// compiles every class below and checks that each state variant targets the attribute it names.

/** A text button that opens something: the trigger of a dialog, a menu, a tooltip. */
export const triggerClass =
  "inline-flex items-center gap-2 rounded-control border border-control-border bg-surface px-3 py-2 text-body font-medium data-hovered:bg-text/6 data-focus-visible:bg-text/6 data-pressed:bg-text/10 data-disabled:text-muted";

/** The trigger of a destructive dialog: a danger button (design principles R5), with the danger Button's states. */
export const dangerTriggerClass =
  "inline-flex items-center gap-2 rounded-control border border-transparent bg-danger px-3 py-2 text-body font-medium text-surface data-hovered:bg-danger/90 data-focus-visible:bg-danger/90 data-pressed:bg-danger/90 data-pressed:translate-y-px data-disabled:bg-text/6 data-disabled:text-muted";

/** The trigger of a select: the same button, with the value on the left and a chevron on the right. */
export const selectTriggerClass = `${triggerClass} w-full justify-between aria-expanded:bg-text/6`;

/** A floating layer: popover, menu, listbox. The only place a shadow is allowed (design principles R8). */
export const popoverClass =
  "min-w-trigger rounded-card border border-hairline bg-surface p-1 shadow-float data-entering:animate-enter data-exiting:animate-exit";

/** One option or menu item. */
export const itemClass =
  "flex cursor-default items-center justify-between rounded-control px-3 py-1 text-body data-focused:bg-text/6 data-hovered:bg-text/6 data-pressed:bg-text/10 data-selected:text-accent data-disabled:text-muted";

export const labelClass = "text-small font-medium";

/**
 * The colour of the dimmed layer behind a dialog: the derived state `scrim` (text at 50%, owner's decision of
 * 2026-10-29, note N116). It is a constant so the /design page draws the same one; a test ties it to
 * derived-states.json, and the contrast test holds the dialog's surface to 3:1 against it.
 */
export const scrimClass = "bg-text/50";

/** The dimmed layer behind a dialog, and the dialog itself. */
export const overlayClass = `fixed inset-0 z-10 flex items-center justify-center ${scrimClass} p-6 data-entering:animate-enter data-exiting:animate-exit`;
export const modalClass =
  "w-full max-w-page rounded-card border border-hairline bg-surface p-6 shadow-float";

export const tooltipClass =
  "rounded-control border border-hairline bg-surface px-2 py-1 text-small shadow-float data-entering:animate-enter data-exiting:animate-exit";

export const tabListClass = "flex gap-1 border-b border-hairline";
export const tabClass =
  "rounded-control px-3 py-2 text-body font-medium text-muted data-hovered:bg-text/6 data-pressed:bg-text/10 data-selected:text-accent data-disabled:text-muted";
export const tabPanelClass = "py-4 text-body";

// Both edges 16px from the window and pushed to the right (`ml-auto`), at most the page's width: the earlier `w-full` with `right-4` put a
// toast 16px past the LEFT edge of a 390px window, cutting its first words (projects stop 4, the first screen that shows toasts).
export const toastRegionClass =
  "fixed inset-x-4 bottom-4 z-10 ml-auto flex max-w-page flex-col gap-2";
export const toastClass =
  "flex items-start justify-between gap-4 rounded-card border border-hairline bg-surface p-4 shadow-float animate-enter";
export const toastDismissClass =
  "rounded-control px-2 py-1 text-small font-medium text-accent hover:bg-text/6 active:bg-text/10";
