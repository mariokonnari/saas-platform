import type { ReactNode } from "react";

/** One labelled sample on the /design page: a caption and the thing it shows. */
export function Sample({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li className="flex flex-col items-start gap-2">
      <span className="text-caption text-muted">{label}</span>
      {children}
    </li>
  );
}

/** A responsive grid of samples. */
export function Samples({ children }: { children: ReactNode }) {
  return <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3">{children}</ul>;
}
