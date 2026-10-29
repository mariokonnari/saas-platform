import { useId, type ComponentPropsWithoutRef, type MouseEvent } from "react";
import { Icon, type IconName } from "./icon.js";

// The button (step d3c). A plain <button>: no React Aria, no class from outside, only the seven tokens.
//
// States, and how each is shown:
//   default          the variant's colours
//   hover, pressed   the variant's tint (hovered: and pressed: are in utilities.css; they match the real
//                    state, and the data-hovered / data-pressed attribute the /design page uses)
//   focus-visible    the one global ring (index.css); never removed here
//   disabled         the native attribute, and a reason that is always visible next to the button
//   loading          aria-busy, a spinner, and the button keeps focus (see below)
//
// A disabled button needs a visible reason, and the types enforce it. The reason is plain text beside the
// button and is linked with aria-describedby, so a person finds it without having to focus a disabled control.
//
// Loading is NOT the native `disabled`: a button that disables itself when it is pressed drops the keyboard
// focus to the page, which is where a keyboard user then starts again. It stays focusable, aria-busy, and
// ignores clicks (Enter and Space also arrive as clicks, so one guard covers them).

export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

const base =
  "inline-flex items-center justify-center gap-2 rounded-control border px-4 py-2 text-body font-medium transition-colors duration-base aria-busy:cursor-progress disabled:cursor-not-allowed";

// Every class is written out in full: Tailwind finds classes by reading the source text.
const variants: Record<ButtonVariant, string> = {
  primary:
    "border-transparent bg-accent text-surface actionable:hovered:bg-accent/90 actionable:pressed:bg-accent/90 actionable:pressed:translate-y-px disabled:bg-text/6 disabled:text-muted",
  danger:
    "border-transparent bg-danger text-surface actionable:hovered:bg-danger/90 actionable:pressed:bg-danger/90 actionable:pressed:translate-y-px disabled:bg-text/6 disabled:text-muted",
  secondary:
    "border-control-border bg-surface text-text actionable:hovered:bg-text/6 actionable:pressed:bg-text/10 disabled:text-muted",
  ghost:
    "border-transparent bg-surface text-text actionable:hovered:bg-text/6 actionable:pressed:bg-text/10 disabled:text-muted",
};

type Own = {
  /** The label. A string, so a button always has an accessible name. */
  children: string;
  variant?: ButtonVariant;
  /** A leading icon, hidden from assistive technology: the label names the button. */
  icon?: IconName;
  loading?: boolean;
};

type Disabling = { disabled?: false; reason?: undefined } | { disabled: true; reason: string };

export type ButtonProps = Omit<
  ComponentPropsWithoutRef<"button">,
  "disabled" | "className" | "style" | "children"
> &
  Own &
  Disabling;

export function Button({
  variant = "secondary",
  icon,
  loading = false,
  disabled,
  reason,
  children,
  type = "button",
  onClick,
  "aria-describedby": describedBy,
  ...rest
}: ButtonProps) {
  const reasonId = useId();
  // The label is the name (WCAG 2.5.3, Label in Name). TypeScript does not check hyphenated JSX attributes, so
  // the types cannot refuse an aria-label that would replace it.
  for (const name of ["aria-label", "aria-labelledby"]) {
    if (name in rest) throw new Error(`A Button is named by its label: do not pass ${name}.`);
  }
  if (disabled === true && (reason ?? "").trim() === "") {
    throw new Error("A disabled Button needs a visible reason (design principles R18).");
  }
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (loading) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };
  const button = (
    <button
      {...rest}
      type={type}
      disabled={disabled === true}
      aria-busy={loading ? true : undefined}
      aria-describedby={
        [describedBy, disabled === true ? reasonId : undefined].filter(Boolean).join(" ") ||
        undefined
      }
      onClick={handleClick}
      className={`${base} ${variants[variant]}`}
    >
      {loading ? <Icon name="loading" /> : icon === undefined ? null : <Icon name={icon} />}
      {children}
    </button>
  );
  if (disabled !== true) return button;
  return (
    <span className="inline-flex flex-col items-start gap-1">
      {button}
      <span id={reasonId} className="text-small text-muted">
        {reason}
      </span>
    </span>
  );
}
