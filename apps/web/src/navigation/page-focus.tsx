import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { useLocation } from "react-router";

// Focus after a client-side page change (auth stop 8a; the landing row "Focus is not moved on a client-side page change", note N243).
//
// In a single-page app a link or a redirect swaps the page without a document load, so the browser does nothing for focus: it stays on the
// link that was pressed (now gone, so it falls to <body>), and a screen reader is not told that a new page arrived. The pattern chosen is
// FOCUS THE NEW PAGE'S HEADING: every page has exactly one <h1> (screens/page.tsx), which is made focusable by script only (tabIndex -1)
// and receives focus after a page change. A screen reader then reads the heading, and the next Tab starts from the top of the new page.
// The alternative, an announced route change (a live region that says "Log in, page loaded"), tells a screen reader but leaves keyboard
// focus on <body>, so the next Tab starts wherever the browser decides.
//
// NOT on the first page of a document load: there the browser itself puts focus on the document and a screen reader reads the new
// document, so moving focus would only skip the person past the top of the page. "First page" means the first page SHOWN, not the first
// location: opening "/" signed out redirects to "/login" before any page renders, and that is still a first load.
//
// How a page change is recognised: react-router gives every history entry a key. The first page shown records its key; a page that is
// shown at another key, or at any key after the first change, moves focus. React StrictMode runs an effect twice on mount in development,
// with the same key, so the second run does not count as a change. The record lives in a provider (App.tsx), so each app, and each test,
// starts with a first load of its own.
//
// A change of the QUERY STRING ALONE is not a page change (projects stop 5): the audit screen keeps its filters in the address, and applying
// a filter makes a new history entry (a new key) on the same path. Focus then stays where the person is (the filter's button), instead of
// jumping to the heading of a page that did not change. A change of the path, with or without a query string, still moves focus.

interface PageChanges {
  firstKey: string | null;
  changed: boolean;
  /** The history entry, and its path, that a page was last shown at. */
  lastKey: string | null;
  pathname: string | null;
}

const PageChangesContext = createContext<RefObject<PageChanges> | null>(null);

export function PageFocusProvider({ children }: { children: ReactNode }) {
  const changes = useRef<PageChanges>({
    firstKey: null,
    changed: false,
    lastKey: null,
    pathname: null,
  });
  return <PageChangesContext value={changes}>{children}</PageChangesContext>;
}

/** Moves focus to `heading` when this page is shown after a client-side page change. Outside a PageFocusProvider it does nothing. */
export function useFocusOnPageChange(heading: RefObject<HTMLElement | null>): void {
  const changes = useContext(PageChangesContext);
  const { key, pathname } = useLocation();
  useEffect(() => {
    if (changes === null) return;
    const record = changes.current;
    if (record.firstKey === null) {
      record.firstKey = key;
      record.lastKey = key;
      record.pathname = pathname;
      return;
    }
    if (!record.changed && key === record.firstKey) return;
    record.changed = true;
    // A NEW history entry on the SAME path is a change of the query string only: not a page change. (A page shown again at the same
    // entry, as after "Try again", still gets focus, as before.)
    const queryOnly = key !== record.lastKey && pathname === record.pathname;
    record.lastKey = key;
    record.pathname = pathname;
    if (queryOnly) return;
    heading.current?.focus();
  }, [changes, key, pathname, heading]);
}
