import { Check, CircleAlert, LoaderCircle, Plus } from "lucide-react";

// The only file that imports the icon library (lint rule design:icon-import, decision note N102). It fixes
// the stroke width, hides an icon from assistive technology unless it carries a meaning, and keeps the set
// of icons the application uses in one list: adding an icon is a change to this file.

/** Stroke width in the library's 24px grid (note N102). */
export const ICON_STROKE_WIDTH = 1.5;

const icons = {
  alert: CircleAlert,
  check: Check,
  loading: LoaderCircle,
  plus: Plus,
};

export type IconName = keyof typeof icons;
export const ICON_NAMES = Object.keys(icons) as IconName[];

const sizeClass = "h-4 w-4 shrink-0";
const classes: Record<IconName, string> = {
  alert: sizeClass,
  check: sizeClass,
  loading: `${sizeClass} animate-spin`,
  plus: sizeClass,
};

/**
 * An icon is decoration unless it has a `label`. Next to a text label (a button, a message) it is hidden from
 * assistive technology, so the text is not read twice. Alone, it needs `label`, which becomes its name.
 */
export function Icon({ name, label }: { name: IconName; label?: string }) {
  const Glyph = icons[name];
  if (label !== undefined && label.trim() === "") {
    throw new Error("An Icon label must not be empty: leave it out for a decorative icon.");
  }
  return label === undefined ? (
    <Glyph aria-hidden="true" strokeWidth={ICON_STROKE_WIDTH} className={classes[name]} />
  ) : (
    <Glyph
      role="img"
      aria-label={label}
      strokeWidth={ICON_STROKE_WIDTH}
      className={classes[name]}
    />
  );
}
