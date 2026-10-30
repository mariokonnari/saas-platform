import { Button, Tooltip, TooltipTrigger } from "react-aria-components";
import { tooltipClass, triggerClass } from "./classes.js";

export interface AppTooltipProps {
  /** The text of the button the tooltip describes. */
  triggerLabel: string;
  /** What the tooltip says. It describes the button; it never replaces the button's own name. */
  text: string;
}

/**
 * A button with a tooltip (React Aria). The tooltip shows at once on keyboard focus, after a short delay on
 * hover, never on touch, and Escape dismisses it without moving focus.
 */
export function AppTooltip({ triggerLabel, text }: AppTooltipProps) {
  return (
    <TooltipTrigger delay={500} closeDelay={0}>
      <Button className={triggerClass}>{triggerLabel}</Button>
      <Tooltip offset={8} className={tooltipClass}>
        {text}
      </Tooltip>
    </TooltipTrigger>
  );
}
