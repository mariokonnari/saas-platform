import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Page } from "./page.js";

// The states every data screen has besides its content (orgs-and-invites stop 6a): loading is `Loading` (screens/page.tsx, a polite
// status); an error is this page, with the fixed sentence of the error (api/errors.ts) and a "Try again" that asks the server again.
// An empty list is the screen's own EmptyState, because what is empty and what to do about it differ per screen.

export function ErrorPage({
  title,
  error,
  retry,
}: {
  title: string;
  error: unknown;
  retry: () => void;
}) {
  return (
    <Page title={title}>
      <Alert tone="error">{messageFor(error)}</Alert>
      <div>
        <Button variant="primary" onClick={retry}>
          Try again
        </Button>
      </div>
    </Page>
  );
}
