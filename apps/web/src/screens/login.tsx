import { useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { useSubmission } from "../forms/use-submission.js";
import { safeReturnTo } from "../navigation/return-to.js";
import { useSession, type LoggedOutFrom } from "../session/session.js";
import { useSignUpState } from "../session/sign-up-open.js";
import { AuthPage } from "./page.js";

// Log in (auth stop 7a; ADR 0013). One error for every failed login (an unknown address, an unverified account, a wrong password: the API
// says the same 401, so this page cannot tell them apart and does not try). After a login the page goes to `returnTo` only if it is a
// same-site path (navigation/return-to.ts), otherwise to the landing of ADR 0011 ("/", stop 6a).

/** Set by the verify and reset pages in the router's state. "Logged out" comes from the session instead (session.tsx says why). */
export type LoginNotice = "verified" | "password_reset" | "invitation_registered";
const NOTICES: Readonly<Record<LoginNotice, string>> = {
  // Stop 6b: after registering from an invitation link, the account and the membership exist; no session was created.
  invitation_registered:
    "Your account is ready and you have joined the organization. Log in to open it.",
  verified: "Your email address is confirmed. Log in with your new password.",
  password_reset:
    "Your password is changed, and every device that was logged in to your account is logged out. Log in with your new password.",
};
const LOGGED_OUT: Readonly<Record<LoggedOutFrom, string>> = {
  here: "You are logged out.",
  everywhere: "You are logged out on every device, this one included.",
};

function noticeIn(state: unknown): string | undefined {
  if (typeof state !== "object" || state === null || !("notice" in state)) return undefined;
  const key = (state as { notice: unknown }).notice;
  return typeof key === "string" && Object.hasOwn(NOTICES, key)
    ? NOTICES[key as LoginNotice]
    : undefined;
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
  const signUp = useSignUpState();
  const notice =
    noticeIn(location.state) ??
    (session.status === "signed-out" && session.loggedOut !== undefined
      ? LOGGED_OUT[session.loggedOut]
      : undefined);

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
    <AuthPage title="Log in">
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
        <Link to="/forgot-password">Forgot your password?</Link>
      </p>
      {/* Only when the server says public sign-up is open (going-public stop 2, ADR 0016 D4); hidden while it is asked and if it fails. */}
      {signUp === "open" ? (
        <p className="text-body">
          New here? <Link to="/sign-up">Create an account</Link>
        </p>
      ) : null}
    </AuthPage>
  );
}
