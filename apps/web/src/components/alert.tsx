import type { Ref } from "react";
import { Icon } from "./icon.js";

// A message about the whole form or page (auth stop 7a), next to the per-field errors of Input. Closed props like every component of ours
// (design principles R22): a tone, an optional title, a string message, and a ref so a form can move focus to it.
//
//   error    role="alert": announced at once, because the person must act on it (a refused login, a busy server). The edge and the icon
//            are danger, the text is `text`: danger is text only for an error (R3), and the words carry the meaning (R6).
//   info     role="status": announced politely. A hairline edge, no icon.
//   success  role="status", with the check icon: something the person did has worked.
//
// It is focusable by script only (tabIndex -1), so a form can move focus to it after a failed submit without adding a Tab stop.

export type AlertTone = "error" | "info" | "success";

const base = "flex items-start gap-2 rounded-control border bg-surface p-3 text-body text-text";
const edges: Record<AlertTone, string> = {
  error: "border-danger",
  info: "border-hairline",
  success: "border-hairline",
};

export type AlertProps = {
  tone: AlertTone;
  /** A short first line, for example "Login failed". */
  title?: string;
  children: string;
  ref?: Ref<HTMLDivElement>;
};

export function Alert({ tone, title, children, ref }: AlertProps) {
  if (children.trim() === "") throw new Error("An Alert needs a message.");
  if (title !== undefined && title.trim() === "") {
    throw new Error("An Alert title must not be empty: leave it out instead.");
  }
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role={tone === "error" ? "alert" : "status"}
      className={`${base} ${edges[tone]}`}
    >
      {tone === "error" ? (
        <span className="text-danger">
          <Icon name="alert" />
        </span>
      ) : tone === "success" ? (
        <Icon name="check" />
      ) : null}
      {/* min-w-0 and wrap-anywhere: a long word (a project's name with no space) wraps inside the box instead of running past its
          edge, found by the real-browser pass at 390 px (projects stop 6). */}
      <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
        {title === undefined ? null : <p className="font-medium">{title}</p>}
        <p>{children}</p>
      </div>
    </div>
  );
}
