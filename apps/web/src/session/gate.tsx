import type { ReactNode } from "react";
import { Navigate, useLocation, useSearchParams } from "react-router";
import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { DEFAULT_AFTER_LOGIN, safeReturnTo } from "../navigation/return-to.js";
import { Loading, Page } from "../screens/page.js";
import { useSession } from "./session.js";

// The route gate (auth stop 7a). It decides what a page shows from the session the server reported, and nothing else. It is display only:
// the API refuses every session route without a valid cookie whatever the page does (ADR 0003, ADR 0013), so a bug here can show a
// screen with no data, never someone else's data.
//
//   RequireSession     a signed-out person is sent to /login, with the page they asked for as `returnTo` (the login page accepts it only
//                      if it is a same-site path: navigation/return-to.ts).
//   RequireSignedOut   a signed-in person is sent away from /login and /sign-up, to where the login would have sent them.
//   Both               show "Loading" until /auth/me has answered, so nothing flashes, and a retry when it could not answer.

function SessionUnknown({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <Page title="Cannot check your session">
      <Alert tone="error">{messageFor(error)}</Alert>
      <div>
        <Button variant="primary" onClick={retry}>
          Try again
        </Button>
      </div>
    </Page>
  );
}

export function RequireSession({ children }: { children: ReactNode }) {
  const { session, reload } = useSession();
  const location = useLocation();
  if (session.status === "loading") return <Loading />;
  if (session.status === "unknown") return <SessionUnknown error={session.error} retry={reload} />;
  if (session.status === "signed-out") {
    // A person who just pressed Log out (or Log out everywhere) on this page is not asking for a page, so the login page gets no returnTo
    // (orgs-and-invites stop 6a: with the landing at "/", the account page is no longer the default, and the next person on this browser
    // should not be sent back into the last one's page).
    const here = `${location.pathname}${location.search}`;
    const to =
      session.loggedOut !== undefined || here === DEFAULT_AFTER_LOGIN
        ? "/login"
        : `/login?returnTo=${encodeURIComponent(here)}`;
    return <Navigate to={to} replace />;
  }
  return children;
}

export function RequireSignedOut({ children }: { children: ReactNode }) {
  const { session } = useSession();
  const [params] = useSearchParams();
  if (session.status === "loading") return <Loading />;
  if (session.status === "signed-in")
    return <Navigate to={safeReturnTo(params.get("returnTo"))} replace />;
  // Signed out, or unknown: the form is shown, and a request it sends gets its own error if the API is still down.
  return children;
}
