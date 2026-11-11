import { useState } from "react";
import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Card } from "../components/card.js";
import { useSession } from "../session/session.js";
import { Page } from "./page.js";

// The first account page (auth stop 7a): the name and the email from `GET /auth/me`, and the logout button. Behind RequireSession, so it
// renders only for a signed-in session. Logout: a 204 and a 401 are both "done" (a repeated logout gets the guard's 401, which also clears
// the cookie: the owner's decision, note N221), so neither shows an error; anything else (a refused request, a network failure) leaves the
// session alive and says so. The page does not navigate: it tells the session, and the gate sends the signed-out page to /login.

export function AccountPage() {
  const { session, client, loggedOut } = useSession();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  if (session.status !== "signed-in") return null;
  const { user } = session;

  const logout = async () => {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      await client.logout();
    } catch (failure) {
      setError(messageFor(failure));
      setPending(false);
      return;
    }
    loggedOut();
  };

  return (
    <Page title="Your account">
      {error === undefined ? null : (
        <Alert tone="error" title="You are still logged in">
          {error}
        </Alert>
      )}
      <Card
        title="Profile"
        footer={
          <Button loading={pending} onClick={() => void logout()}>
            Log out
          </Button>
        }
      >
        <dl className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <dt className="text-small text-muted">Name</dt>
            <dd>{user.name}</dd>
          </div>
          <div className="flex flex-col gap-1">
            <dt className="text-small text-muted">Email</dt>
            <dd>{user.email}</dd>
          </div>
        </dl>
      </Card>
    </Page>
  );
}
