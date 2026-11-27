import { PASSWORD_RESET_TTL_SECONDS } from "@saas/shared";
import { useState } from "react";
import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { emailProblem } from "../forms/email.js";
import { useSubmission } from "../forms/use-submission.js";
import { useSession } from "../session/session.js";
import { AuthPage } from "./page.js";

// Forgot password (auth stop 7b; ADR 0013, the flow table and the stop 5b amendment). One field. The API answers the same 202 for a verified
// address (a reset link, 1 hour), an unverified one (a new confirmation link: it has no password to reset) and an unknown one (nothing), so
// this page shows ONE result for all three and is worded to be true in each. It is not the sign-up "check your email" page: that page says
// "choose your password, 24 hours", which is not true of a reset link. The page stays where it is (the address is not carried anywhere),
// and focus moves to the result. Not gated: it is harmless to a signed-in person, and the password-changed email links here.

const HOURS = PASSWORD_RESET_TTL_SECONDS / 3600;

export const FORGOT_RESULT = `If an account uses this address, we sent it an email. Open the link in it to choose a new password; the link works for ${HOURS} ${HOURS === 1 ? "hour" : "hours"}. If the address was never confirmed, the email holds a confirmation link instead.`;

interface Problems {
  email?: string;
  form?: string;
}

export function ForgotPasswordPage() {
  const { client } = useSession();
  const submission = useSubmission();
  const [email, setEmail] = useState("");
  const [problems, setProblems] = useState<Problems>({});
  const [sent, setSent] = useState(false);

  const onSubmit = submission.handle(async () => {
    setSent(false);
    const found: Problems = {};
    const emailError = emailProblem(email);
    if (emailError !== undefined) found.email = emailError;
    setProblems(found);
    if (Object.keys(found).length > 0) return false;
    try {
      await client.forgotPassword({ email: email.trim() });
    } catch (error) {
      setProblems({ form: messageFor(error) });
      return false;
    }
    setSent(true);
    return true;
  });

  return (
    <AuthPage title="Reset your password">
      <p className="text-body text-muted">
        Enter the email address of your account. We will send you a link to choose a new password.
      </p>
      {sent ? (
        <Alert ref={submission.resultRef} tone="success" title="Check your email">
          {FORGOT_RESULT}
        </Alert>
      ) : null}
      {problems.form === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title="The email was not sent">
          {problems.form}
        </Alert>
      )}
      <form ref={submission.formRef} noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
        <Input
          label="Email"
          name="email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          {...(problems.email === undefined ? {} : { error: problems.email })}
        />
        <div>
          <Button type="submit" variant="primary" loading={submission.pending}>
            Send reset link
          </Button>
        </div>
      </form>
      <p className="text-body">
        Remembered it? <Link to="/login">Back to log in</Link>
      </p>
    </AuthPage>
  );
}
