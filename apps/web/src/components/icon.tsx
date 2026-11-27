import { Check, CircleAlert, LoaderCircle, Mail, Plus } from "lucide-react";

// The only file that imports the icon library (lint rule design:icon-import, decision note N102). It fixes
// the stroke width, hides an icon from assistive technology unless it carries a meaning, and keeps the set
// of icons the application uses in one list: adding an icon is a change to this file.
//
// Two sizes, closed (orgs-and-invites stop 1): `small` (16px) beside text, which is every icon so far, and `large`
// (24px) for the one place a glyph stands on its own, the soft circle of an empty state.

/** Stroke width in the library's 24px grid (note N102). */
export const ICON_STROKE_WIDTH = 1.5;

const icons = {
  alert: CircleAlert,
  check: Check,
  loading: LoaderCircle,
  mail: Mail,
  plus: Plus,
};

export type IconName = keyof typeof icons;
export const ICON_NAMES = Object.keys(icons) as IconName[];

export type IconSize = "small" | "large";
// Every class is written out in full: Tailwind finds classes by reading the source text.
const sizeClasses: Record<IconSize, string> = {
  small: "h-4 w-4 shrink-0",
  large: "h-6 w-6 shrink-0",
};

/**
 * An icon is decoration unless it has a `label`. Next to a text label (a button, a message) it is hidden from
 * assistive technology, so the text is not read twice. Alone, it needs `label`, which becomes its name.
 */
export function Icon({
  name,
  label,
  size = "small",
}: {
  name: IconName;
  label?: string;
  size?: IconSize;
}) {
  const Glyph = icons[name];
  if (label !== undefined && label.trim() === "") {
    throw new Error("An Icon label must not be empty: leave it out for a decorative icon.");
  }
  const className = name === "loading" ? `${sizeClasses[size]} animate-spin` : sizeClasses[size];
  return label === undefined ? (
    <Glyph aria-hidden="true" strokeWidth={ICON_STROKE_WIDTH} className={className} />
  ) : (
    <Glyph role="img" aria-label={label} strokeWidth={ICON_STROKE_WIDTH} className={className} />
  );
}
