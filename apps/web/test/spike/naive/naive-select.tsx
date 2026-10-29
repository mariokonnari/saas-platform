import { useState } from "react";

// The negative control for the select: a button and a list of clickable divs. It works with a mouse and
// nothing else: no keyboard, no roles, no typeahead, no focus return, and no form field.
export function NaiveSelect({
  label,
  placeholder,
  options,
}: {
  label: string;
  placeholder: string;
  options: readonly { id: string; label: string }[];
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<string | null>(null);
  return (
    <div>
      <span>{label}</span>
      <button type="button" onClick={() => setOpen(!open)}>
        {value ?? placeholder} {label}
      </button>
      {open ? (
        <div>
          {options.map((option) => (
            <div
              key={option.id}
              onClick={() => {
                setValue(option.label);
                setOpen(false);
              }}
            >
              {option.label}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
