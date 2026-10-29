import { useId, type ReactNode } from "react";

// The card (step d3c): a titled group with a hairline edge and no shadow (design principles R7 and R8). It is
// not a clickable surface: a card that does something holds a Button. The title is a real heading, and the
// level is the caller's choice so the page's heading order stays right. The group is named by that heading.

export type CardProps = {
  title: string;
  /** The heading level of the title: 2, 3 or 4. */
  level?: 2 | 3 | 4;
  children: ReactNode;
  /** Actions at the bottom, usually one Button. */
  footer?: ReactNode;
};

export function Card({ title, level = 2, children, footer }: CardProps) {
  const titleId = useId();
  if (title.trim() === "") throw new Error("A Card needs a title.");
  const Heading = `h${level}` as const;
  return (
    <div
      role="group"
      aria-labelledby={titleId}
      className="flex flex-col gap-4 rounded-card border border-hairline bg-surface p-6"
    >
      <Heading id={titleId} className="text-heading-sm">
        {title}
      </Heading>
      <div className="text-body">{children}</div>
      {footer === undefined ? null : (
        <div className="flex flex-wrap gap-2 border-t border-hairline pt-4">{footer}</div>
      )}
    </div>
  );
}
