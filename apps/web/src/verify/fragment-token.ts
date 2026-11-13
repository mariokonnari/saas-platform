// The token of an email link (auth stop 7a; ADR 0013 D1 rule 1). The links are `/verify#token=...` and, since stop 7b uses it, the reset
// link `/reset#token=...`. This is the ONE module that reads a fragment or rewrites the address bar: both pages ask it for the token of
// their own path (`fragmentTokenFor`), and a scan (test/verify/one-scrub.test.ts) fails if any other file of src does it. A fragment is never sent to a server,
// so the token is in no access log, proxy log or Referer. What is left is the browser itself: the address bar, the history entry (and so
// the history list and session restore), and anything that reads `location`. So the token is taken out of the URL BEFORE the app renders:
// `captureFragmentToken` runs in main.tsx before the router exists, reads the fragment once, keeps the token in this module's memory, and
// replaces the current history entry with the same URL minus the fragment (`history.replaceState`, which REPLACES the entry, so no
// earlier entry is left holding the token, and the history list does not grow).
//
// A second link opened while the page is already open (the address bar changed only after the `#`) arrives as a `hashchange`, with no
// reload; `watchFragmentToken` handles it the same way.
//
// The token is never written to storage, a cookie, the console, an error or the router's state. It lives here until the verification
// succeeds (`forgetFragmentToken`) or the tab is closed. A reload after the scrub loses it on purpose: the page then says the link must be
// opened again from the email.

const PARAMETER = "token";

let captured: { path: string; token: string } | null = null;
const listeners = new Set<() => void>();

/** The token in a fragment such as `#token=abc`, or null. Only the `token` parameter is read; the rest of the fragment is dropped too. */
function tokenIn(hash: string): string | null {
  if (!hash.startsWith("#") || hash.length < 2) return null;
  const value = new URLSearchParams(hash.slice(1)).get(PARAMETER);
  return value === null || value === "" ? null : value;
}

/**
 * Reads a token from the fragment of the current URL, keeps it, and removes the whole fragment from the address bar and the current
 * history entry. A fragment with no token is left alone. Returns whether a token was taken.
 */
export function captureFragmentToken(win: Window = window): boolean {
  const { pathname, search, hash } = win.location;
  const token = tokenIn(hash);
  if (token === null) return false;
  win.history.replaceState(win.history.state, "", `${pathname}${search}`);
  captured = { path: pathname, token };
  for (const listener of listeners) listener();
  return true;
}

/** Captures a token that arrives by a fragment-only change of the URL (no reload). Returns the function that stops watching. */
export function watchFragmentToken(win: Window = window): () => void {
  const onHashChange = () => {
    captureFragmentToken(win);
  };
  win.addEventListener("hashchange", onHashChange);
  return () => win.removeEventListener("hashchange", onHashChange);
}

/** The token captured for `path` (for example "/verify"), or null. A token that arrived on another page is not handed out. */
export function fragmentTokenFor(path: string): string | null {
  return captured !== null && captured.path === path ? captured.token : null;
}

/** Drops the token: after a successful verification, and between tests. */
export function forgetFragmentToken(): void {
  captured = null;
  for (const listener of listeners) listener();
}

/** For `useSyncExternalStore`: a page re-reads the token when a new one is captured. */
export function subscribeFragmentToken(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
