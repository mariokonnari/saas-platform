// The negative control for the tooltip: the `title` attribute. It is what many pages use. It appears on
// mouse hover only, is not exposed as a tooltip, and does not appear on keyboard focus.
export function NaiveTooltip({ triggerLabel, text }: { triggerLabel: string; text: string }) {
  return (
    <button type="button" title={text}>
      {triggerLabel}
    </button>
  );
}
