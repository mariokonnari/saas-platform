import { useEffect, useRef, useState } from "react";
import { ApiError, messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Card } from "../components/card.js";
import { AppDialog } from "../components/dialog.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { PASSWORD_HINT, passwordProblem } from "../forms/password.js";
import { useSubmission } from "../forms/use-submission.js";
import { PATHS } from "../navigation/paths.js";
import { useSession, type LoggedOutFrom } from "../session/session.js";
import { Page } from "./page.js";

// The account page (auth stop 7a; stop 7b added change password and log out everywhere). Behind RequireSession, so it renders only for a
// signed-in session. It never navigates: it tells the session, and the gate sends a signed-out page to /login.
//
//   Log out (7a)           a 204 and a 401 are both "done" (a repeated logout gets the guard's 401, which also clears the cookie: note
//                          N221); anything else (a refused request, a network failure) leaves the session alive and says so.
//   Change password (7b)   the current and the new password. A wrong current password is one `400 invalid_current_password`, shown on the
//                          field, and the person STAYS logged in (the API leaves the cookie). On success the API has rotated this session
//                          (a new cookie and a new CSRF token, which the client now holds) and ended every other one, and says so.
//   Log out everywhere (7b) a destructive action (design principles R25): a danger button opens an alert dialog that starts on Cancel;
//                          only its confirm button sends the request. A 204, or the 401 of a session already gone, is "done" as for logout.
//   Both logouts (stop 6a)  the session clears the query cache and REMOVES the remembered organization (App.tsx, the owner's decision N373).

const CHANGED =
  "Your password is changed. Every other device that was logged in to your account is logged out; this one stays logged in. We sent an email to your address about the change.";

interface PasswordProblems {
  current?: string;
  next?: string;
  form?: string;
}

function ChangePasswordCard() {
  const { client } = useSession();
  const submission = useSubmission();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [problems, setProblems] = useState<PasswordProblems>({});
  const [changed, setChanged] = useState(false);

  const onSubmit = submission.handle(async () => {
    setChanged(false);
    const found: PasswordProblems = {};
    if (current === "") found.current = "Enter your current password.";
    const nextProblem = passwordProblem(next);
    if (nextProblem !== undefined) found.next = nextProblem;
    setProblems(found);
    if (Object.keys(found).length > 0) return false;
    try {
      await client.changePassword({ currentPassword: current, newPassword: next });
    } catch (error) {
      // A 401 (this session was ended in the meantime) needs nothing here: the client tells the session, and the gate goes to /login.
      if (error instanceof ApiError && error.kind === "invalid_current_password")
        setProblems({ current: messageFor(error) });
      else if (error instanceof ApiError && error.kind === "password")
        setProblems({ next: messageFor(error) });
      else setProblems({ form: messageFor(error) });
      return false;
    }
    setCurrent("");
    setNext("");
    setChanged(true);
    return true;
  });

  return (
    <Card title="Password">
      <div className="flex flex-col gap-4">
        {changed ? (
          <Alert ref={submission.resultRef} tone="success" title="Password changed">
            {CHANGED}
          </Alert>
        ) : null}
        {problems.form === undefined ? null : (
          <Alert ref={submission.alertRef} tone="error" title="The password was not changed">
            {problems.form}
          </Alert>
        )}
        <form
          ref={submission.formRef}
          noValidate
          onSubmit={onSubmit}
          className="flex flex-col gap-4"
        >
          <Input
            label="Current password"
            name="currentPassword"
            type="password"
            autoComplete="current-password"
            required
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
            {...(problems.current === undefined ? {} : { error: problems.current })}
          />
          <Input
            label="New password"
            name="newPassword"
            type="password"
            autoComplete="new-password"
            required
            hint={PASSWORD_HINT}
            value={next}
            onChange={(event) => setNext(event.target.value)}
            {...(problems.next === undefined ? {} : { error: problems.next })}
          />
          <div>
            <Button type="submit" variant="primary" loading={submission.pending}>
              Change password
            </Button>
          </div>
        </form>
      </div>
    </Card>
  );
}

export function AccountPage() {
  const { session, client, loggedOut } = useSession();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | undefined>();

  // A failed logout keeps the person here; focus goes to the alert that says so (the form rule of use-submission.ts, for these buttons).
  useEffect(() => {
    if (error !== undefined) errorRef.current?.focus();
  }, [error]);

  if (session.status !== "signed-in") return null;
  const { user } = session;

  const end = async (from: LoggedOutFrom) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    try {
      await (from === "here" ? client.logout() : client.logoutAll());
    } catch (failure) {
      setError(messageFor(failure));
      setPending(false);
      inFlight.current = false;
      return;
    }
    loggedOut(from);
  };

  return (
    <Page title="Your account">
      {error === undefined ? null : (
        <Alert ref={errorRef} tone="error" title="You are still logged in">
          {error}
        </Alert>
      )}
      <Card
        title="Profile"
        footer={
          <Button loading={pending} onClick={() => void end("here")}>
            Log out
          </Button>
        }
      >
        <dl className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <dt className="text-small text-muted">Name</dt>
            <dd className="wrap-anywhere">{user.name}</dd>
          </div>
          <div className="flex flex-col gap-1">
            <dt className="text-small text-muted">Email</dt>
            <dd className="wrap-anywhere">{user.email}</dd>
          </div>
        </dl>
      </Card>
      <ChangePasswordCard />
      <p className="text-body">
        <Link to={PATHS.organizations}>Your organizations</Link>
      </p>
      <Card title="Every device">
        <div className="flex flex-col gap-4">
          <p className="text-body text-muted">
            Log out on every phone, tablet and computer where your account is logged in, this one
            included.
          </p>
          <div>
            <AppDialog
              destructive
              triggerLabel="Log out everywhere"
              title="Log out on every device?"
              closeLabel="Cancel"
              confirm={{ label: "Log out everywhere", onConfirm: () => void end("everywhere") }}
            >
              Every session of your account ends, this one included. You will need to log in again
              on each device.
            </AppDialog>
          </div>
        </div>
      </Card>
    </Page>
  );
}
