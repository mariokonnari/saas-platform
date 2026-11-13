import { useEffect, useRef, type ReactNode } from "react";
import { useFocusOnPageChange } from "../navigation/page-focus.js";

// The frame of every screen (auth stop 7a): one <main>, one <h1>, and the document title, so each page has a name in the tab and in a
// screen reader's list of windows. The width is the page token; the space between groups is a multiple of 8 (R11).
// Stop 8a: after a client-side page change, focus moves to the <h1> (navigation/page-focus.tsx), so it is focusable by script only.

export const APP_NAME = "SaaS platform";

export function Page({ title, children }: { title: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${title} · ${APP_NAME}`;
  }, [title]);
  useFocusOnPageChange(heading);
  return (
    <main className="mx-auto flex w-full max-w-page flex-col gap-6 px-4 py-12">
      <h1 ref={heading} tabIndex={-1} className="text-display">
        {title}
      </h1>
      {children}
    </main>
  );
}

/** While the session is not known yet: a polite status, so a screen reader hears that something is happening. */
export function Loading() {
  return (
    <main className="mx-auto flex w-full max-w-page flex-col gap-6 px-4 py-12">
      <p role="status" className="text-body text-muted">
        Loading…
      </p>
    </main>
  );
}
