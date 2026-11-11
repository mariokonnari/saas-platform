import { useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { ApiError, messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { PASSWORD_HINT, passwordProblem } from "../forms/password.js";
import { useSubmission } from "../forms/use-submission.js";
import { useSession } from "../session/session.js";
import {
  forgetFragmentToken,
  fragmentTokenFor,
  subscribeFragmentToken,
} from "../verify/fragment-token.js";
import { Page } from "./page.js";

// Verify (auth stop 7a; ADR 0013 D1 B). The link of the email is `/verify#token=...`. main.tsx has already taken the token out of the URL
// before this page rendered (verify/fragment-token.ts), so this page reads it from memory and never from `location`. Opening the page
// changes nothing on the server: only the POST consumes the token (D1 rule 3), so a link scanner that fetches the page cannot burn it.
//
// The person chooses a password here. The client checks only the length bounds (a hint); the server's code is the answer that counts, and
// a refused password keeps the token usable (note N221), so the person can simply try another. On success: no session is created (the flow
// table), so the page goes to the login page, which says the address is confirmed.

const PATH = "/verify";

export function VerifyPage() {
  const { client } = useSession();
  const navigate = useNavigate();
  const submission = useSubmission();
  const token = useSyncExternalStore(subscribeFragmentToken, () => fragmentTokenFor(PATH));
  const [password, setPassword] = useState("");
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [formError, setFormError] = useState<{ message: string; linkDead: boolean } | undefined>();

  if (token === null) {
    return (
      <Page title="Open the link from your email">
        <Alert tone="info">
          This page needs the link from your email. Open the email and select the link again. If the
          link has expired, sign up again with the same address to get a new one.
        </Alert>
        <p className="text-body">
          <Link to="/sign-up">Sign up again</Link>
        </p>
      </Page>
    );
  }

  const onSubmit = submission.handle(async () => {
    setFormError(undefined);
    const problem = passwordProblem(password);
    setFieldError(problem);
    if (problem !== undefined) return false;
    try {
      await client.verify({ token, password });
    } catch (error) {
      if (error instanceof ApiError && error.kind === "password") {
        setFieldError(messageFor(error));
      } else {
        setFormError({
          message: messageFor(error),
          linkDead: error instanceof ApiError && error.kind === "invalid_token",
        });
      }
      return false;
    }
    forgetFragmentToken();
    void navigate("/login", { replace: true, state: { notice: "verified" } });
    return true;
  });

  return (
    <Page title="Choose your password">
      <p className="text-body text-muted">
        This confirms your email address. You will log in with the password next.
      </p>
      {formError === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title="The password was not set">
          {formError.message}
        </Alert>
      )}
      {formError?.linkDead === true ? (
        <p className="text-body">
          <Link to="/sign-up">Sign up again</Link>
        </p>
      ) : null}
      <form ref={submission.formRef} noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
        <Input
          label="New password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          hint={PASSWORD_HINT}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          {...(fieldError === undefined ? {} : { error: fieldError })}
        />
        <div>
          <Button type="submit" variant="primary" loading={submission.pending}>
            Set password
          </Button>
        </div>
      </form>
    </Page>
  );
}
