import { EMAIL_VERIFICATION_TTL_SECONDS } from "@saas/shared";
import { useState } from "react";
import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Card } from "../components/card.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { emailProblem } from "../forms/email.js";
import { useSubmission } from "../forms/use-submission.js";
import { useSession } from "../session/session.js";
import { AuthPage } from "./page.js";

// The one result of sign-up (auth stop 7a). Worded so it is true in every case the API cannot reveal: a new address gets a link, an
// unverified one a new link, an existing account an "account exists" email with a login link (ADR 0013, the flow table).
//
// Stop 7b: resend. The address was not carried here from sign-up (note N235 (b): not in the URL, not in the history state), so the form asks
// for it again. The API answers the same 202 for every address (an unverified one gets a new link that replaces the old one, a confirmed
// one the "account exists" email, an unknown one nothing), so the result is ONE sentence that is true in all three cases. A 429 says when
// to try again, from the one error mapping (Retry-After in words).

const HOURS = EMAIL_VERIFICATION_TTL_SECONDS / 3600;

export const RESEND_RESULT =
  "If an account uses this address, we sent it a new email. If the address is not confirmed yet, the email holds a new link and the earlier link stops working. If it is confirmed already, the email holds a link to log in.";

export function CheckEmailPage() {
  const { client } = useSession();
  const submission = useSubmission();
  const [email, setEmail] = useState("");
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | undefined>();
  const [sent, setSent] = useState(false);

  const onSubmit = submission.handle(async () => {
    setSent(false);
    setFormError(undefined);
    const problem = emailProblem(email);
    setFieldError(problem);
    if (problem !== undefined) return false;
    try {
      await client.resendVerification({ email: email.trim() });
    } catch (error) {
      setFormError(messageFor(error));
      return false;
    }
    setSent(true);
    return true;
  });

  return (
    <AuthPage title="Check your email">
      <p className="text-body">
        We sent a message to the address you entered. Open the link in it to choose your password.
        The link works for {HOURS} hours.
      </p>
      <Card title="Nothing arrived?">
        <div className="flex flex-col gap-4">
          <p className="text-body text-muted">
            Check your spam folder first. Or enter the address again, and we will send a new link.
          </p>
          {sent ? (
            <Alert ref={submission.resultRef} tone="success" title="Sent">
              {RESEND_RESULT}
            </Alert>
          ) : null}
          {formError === undefined ? null : (
            <Alert ref={submission.alertRef} tone="error" title="The email was not sent">
              {formError}
            </Alert>
          )}
          <form
            ref={submission.formRef}
            noValidate
            onSubmit={onSubmit}
            className="flex flex-col gap-4"
          >
            <Input
              label="Email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              {...(fieldError === undefined ? {} : { error: fieldError })}
            />
            <div>
              <Button type="submit" variant="primary" loading={submission.pending}>
                Send the link again
              </Button>
            </div>
          </form>
        </div>
      </Card>
      <p className="text-body">
        <Link to="/login">Back to log in</Link>
      </p>
    </AuthPage>
  );
}
