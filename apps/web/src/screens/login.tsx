import { useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { useSubmission } from "../forms/use-submission.js";
import { safeReturnTo } from "../navigation/return-to.js";
import { useSession } from "../session/session.js";
import { Page } from "./page.js";

// Log in (auth stop 7a; ADR 0013). One error for every failed login (an unknown address, an unverified account, a wrong password: the API
// says the same 401, so this page cannot tell them apart and does not try). After a login the page goes to `returnTo` only if it is a
// same-site path (navigation/return-to.ts), otherwise to the account page.

/** Set by the verify page in the router's state. "Logged out" comes from the session instead (session.tsx says why). */
const NOTICES: Readonly<Record<string, string>> = {
  verified: "Your email address is confirmed. Log in with your new password.",
};
const LOGGED_OUT = "You are logged out.";

function noticeIn(state: unknown): string | undefined {
  if (typeof state !== "object" || state === null || !("notice" in state)) return undefined;
  const key = (state as { notice: unknown }).notice;
  return typeof key === "string" ? NOTICES[key] : undefined;
}

interface Problems {
  email?: string;
  password?: string;
  form?: string;
}

export function LoginPage() {
  const { client, signedIn, session } = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const submission = useSubmission();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [problems, setProblems] = useState<Problems>({});
  const notice =
    noticeIn(location.state) ??
    (session.status === "signed-out" && session.loggedOut === true ? LOGGED_OUT : undefined);

  const onSubmit = submission.handle(async () => {
    const found: Problems = {};
    if (email.trim() === "") found.email = "Enter your email address.";
    if (password === "") found.password = "Enter your password.";
    setProblems(found);
    if (Object.keys(found).length > 0) return false;
    let user;
    try {
      user = await client.login({ email: email.trim(), password });
    } catch (error) {
      setProblems({ form: messageFor(error) });
      return false;
    }
    void navigate(safeReturnTo(params.get("returnTo")), { replace: true });
    signedIn(user);
    return true;
  });

  return (
    <Page title="Log in">
      {notice === undefined ? null : <Alert tone="success">{notice}</Alert>}
      {problems.form === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title="Login failed">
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
        <Input
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          {...(problems.password === undefined ? {} : { error: problems.password })}
        />
        <div>
          <Button type="submit" variant="primary" loading={submission.pending}>
            Log in
          </Button>
        </div>
      </form>
      <p className="text-body">
        New here? <Link to="/sign-up">Create an account</Link>
      </p>
    </Page>
  );
}
