import { useId, type ReactNode } from "react";

// The table (step d3c): a real <table>, so a screen reader announces rows, columns and headers. A caption is
// required and is the table's name. Every header cell says what it is a header of (`scope`), and the types
// make that required. Rules between rows are hairline (decorative, R7). Rows are not interactive, so they have
// no hover tint: a tint would say "you can press this".
//
// A wide table scrolls sideways inside its own box. That box is focusable, so a keyboard user can scroll it
// (axe: scrollable-region-focusable); the cost is one extra Tab stop per table, a known limit.

type Align = "start" | "end";

const alignClass: Record<Align, string> = {
  start: "text-left",
  end: "text-right tabular-nums",
};

const cell = "border-b border-hairline px-3 py-2";

export function Table({ caption, children }: { caption: string; children: ReactNode }) {
  const captionId = useId();
  if (caption.trim() === "") throw new Error("A Table needs a caption: it is the table's name.");
  return (
    <div role="group" aria-labelledby={captionId} tabIndex={0} className="overflow-x-auto">
      <table className="w-full border-collapse text-small">
        <caption id={captionId} className="pb-2 text-left text-muted">
          {caption}
        </caption>
        {children}
      </table>
    </div>
  );
}

export function TableHead({ children }: { children: ReactNode }) {
  return <thead>{children}</thead>;
}

export function TableBody({ children }: { children: ReactNode }) {
  return <tbody>{children}</tbody>;
}

export function TableRow({ children }: { children: ReactNode }) {
  return <tr>{children}</tr>;
}

/** A header cell. `scope` is required: "col" for a column header, "row" for the first cell of a row. */
export function TableHeader({
  scope,
  align = "start",
  children,
}: {
  scope: "col" | "row";
  align?: Align;
  children: ReactNode;
}) {
  const tone = scope === "col" ? "font-medium text-muted" : "font-medium";
  return (
    <th scope={scope} className={`${cell} ${tone} ${alignClass[align]}`}>
      {children}
    </th>
  );
}

export function TableCell({ align = "start", children }: { align?: Align; children: ReactNode }) {
  return <td className={`${cell} ${alignClass[align]}`}>{children}</td>;
}
