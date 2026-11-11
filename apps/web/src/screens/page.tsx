import { useEffect, type ReactNode } from "react";

// The frame of every screen (auth stop 7a): one <main>, one <h1>, and the document title, so each page has a name in the tab and in a
// screen reader's list of windows. The width is the page token; the space between groups is a multiple of 8 (R11).

export const APP_NAME = "SaaS platform";

export function Page({ title, children }: { title: string; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} · ${APP_NAME}`;
  }, [title]);
  return (
    <main className="mx-auto flex w-full max-w-page flex-col gap-6 px-4 py-12">
      <h1 className="text-display">{title}</h1>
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
