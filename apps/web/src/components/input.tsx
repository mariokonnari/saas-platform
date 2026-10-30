import { useId, type ComponentPropsWithoutRef } from "react";
import { Icon } from "./icon.js";

// The text field (step d3c). A plain <input> with a label that is always visible and always attached to it.
//
// States: default; focus (the one global ring, index.css); invalid, which needs a message (the `error`
// prop is both: giving it makes the field invalid, so a field cannot be invalid without saying why); and
// disabled, which needs a visible reason like a disabled Button does.
//
// An error is never colour alone (design principles R6): it is text with an icon, linked to the field with
// aria-describedby, and the field says aria-invalid. The message lives in a polite live region that is
// always mounted, so a screen reader announces it when it appears (the region exists before the message,
// the same rule the toast follows).
//
// The edge of the field is control-border, or danger when invalid; never hairline (ADR 0009 rule 19).

const fieldBase =
  "w-full rounded-control border bg-surface px-3 py-2 text-body text-text transition-colors duration-base disabled:bg-text/6 disabled:text-muted disabled:cursor-not-allowed";

const NAMING_ATTRIBUTES = ["aria-label", "aria-labelledby", "aria-invalid"];

type Own = {
  label: string;
  /** Help that is always visible, for example the format that is expected. */
  hint?: string;
  /** The message that makes the field invalid. Leave it out when the value is fine. */
  error?: string;
  required?: boolean;
};

type Disabling = { disabled?: false; reason?: undefined } | { disabled: true; reason: string };

export type InputProps = Omit<
  ComponentPropsWithoutRef<"input">,
  | "disabled"
  | "className"
  | "style"
  | "id"
  | "required"
  | "aria-invalid"
  | "aria-describedby"
  | "aria-label"
  | "aria-labelledby"
> &
  Own &
  Disabling;

export function Input({
  label,
  hint,
  error,
  required = false,
  disabled,
  reason,
  type = "text",
  ...rest
}: InputProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const reasonId = `${id}-reason`;
  if (label.trim() === "") throw new Error("An Input needs a label.");
  // TypeScript does not check hyphenated JSX attributes, so the types cannot refuse these. An aria-label would
  // replace the visible label as the accessible name, and aria-invalid is set from `error` alone.
  for (const name of NAMING_ATTRIBUTES) {
    if (name in rest)
      throw new Error(`An Input is named by its visible label: do not pass ${name}.`);
  }
  if (disabled === true && (reason ?? "").trim() === "") {
    throw new Error("A disabled Input needs a visible reason (design principles R18).");
  }
  const invalid = error !== undefined && error.trim() !== "";
  const describedBy =
    [
      hint === undefined ? undefined : hintId,
      invalid ? errorId : undefined,
      disabled === true ? reasonId : undefined,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-small font-medium">
        {label}
        {required ? <span className="font-normal text-muted"> (required)</span> : null}
      </label>
      {hint === undefined ? null : (
        <p id={hintId} className="text-small text-muted">
          {hint}
        </p>
      )}
      <input
        {...rest}
        id={id}
        type={type}
        required={required}
        disabled={disabled === true}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        className={`${fieldBase} ${invalid ? "border-danger" : "border-control-border"}`}
      />
      <div aria-live="polite">
        {invalid ? (
          <p id={errorId} className="flex items-center gap-1 text-small text-danger">
            <Icon name="alert" />
            {error}
          </p>
        ) : null}
      </div>
      {disabled === true ? (
        <p id={reasonId} className="text-small text-muted">
          {reason}
        </p>
      ) : null}
    </div>
  );
}
