import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { Wordmark } from "../components/brand.js";
import { useFocusOnPageChange } from "../navigation/page-focus.js";

// The frame of every screen (auth stop 7a): one <main>, one <h1>, and the document title, so each page has a name in the tab and in a
// screen reader's list of windows. The width is the page token; the space between groups is a multiple of 8 (R11).
// Stop 8a: after a client-side page change, focus moves to the <h1> (navigation/page-focus.tsx), so it is focusable by script only.

export const APP_NAME = "SaaS platform";

/** The document title and the focus after a page change, for every frame below. */
function usePageFrame(title: string): RefObject<HTMLHeadingElement | null> {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${title} · ${APP_NAME}`;
  }, [title]);
  useFocusOnPageChange(heading);
  return heading;
}

export function Page({ title, children }: { title: string; children: ReactNode }) {
  const heading = usePageFrame(title);
  return (
    <main className="mx-auto flex w-full max-w-page flex-col gap-6 px-4 py-12">
      <h1 ref={heading} tabIndex={-1} className="text-display wrap-anywhere">
        {title}
      </h1>
      {children}
    </main>
  );
}

/**
 * The frame of the auth pages (orgs-and-invites stop 6a; the ADR 0009 amendment of 2026-11-25, step 3 of "What follows the owner's
 * approval"): the wash, the accent at 4%, fills the viewport behind them, the wordmark stands on it, and the page itself is a surface panel
 * with a hairline edge. Only the wordmark's text is on the wash (the classified pair text on wash); every field, button and link is on the
 * surface, so no control edge meets the wash (control-border on wash is not a classified pair). This is the ONE place of the app that
 * paints the wash (test/screens/auth-frame.test.tsx).
 */
export function AuthPage({ title, children }: { title: string; children: ReactNode }) {
  const heading = usePageFrame(title);
  return (
    <div className="min-h-screen bg-accent/4 px-4 py-12">
      <div className="mx-auto flex w-full max-w-page flex-col gap-6">
        <Wordmark name={APP_NAME} />
        <main className="flex flex-col gap-6 rounded-card border border-hairline bg-surface p-6">
          <h1 ref={heading} tabIndex={-1} className="text-display wrap-anywhere">
            {title}
          </h1>
          {children}
        </main>
      </div>
    </div>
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
