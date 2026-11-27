import type { ReactNode } from "react";
import { Icon, type IconName } from "./icon.js";

// The empty state (orgs-and-invites stop 1, the visual identity, proposal B): what a list shows when it has nothing
// yet. One icon in a soft circle (the selected tint, with the icon in the accent), a title that says what is empty,
// one sentence that says what to do, and at most one action (R4). The icon is decoration: the title carries the
// meaning (R6, R16). The title is a real heading, and its level is the caller's, as a Card's is.

export type EmptyStateProps = {
  icon: IconName;
  title: string;
  description: string;
  /** The heading level of the title: 2, 3 or 4. */
  level?: 2 | 3 | 4;
  /** At most one action, usually a Button. */
  action?: ReactNode;
};

export function EmptyState({ icon, title, description, level = 2, action }: EmptyStateProps) {
  if (title.trim() === "") throw new Error("An EmptyState needs a title.");
  if (description.trim() === "") throw new Error("An EmptyState needs a description.");
  const Heading = `h${level}` as const;
  return (
    <div className="flex flex-col items-center gap-4 px-6 py-12 text-center">
      <span className="inline-flex h-12 w-12 items-center justify-center rounded-pill bg-accent/10 text-accent">
        <Icon name={icon} size="large" />
      </span>
      <div className="flex flex-col gap-1">
        <Heading className="text-heading-sm">{title}</Heading>
        <p className="text-body text-muted">{description}</p>
      </div>
      {action}
    </div>
  );
}
