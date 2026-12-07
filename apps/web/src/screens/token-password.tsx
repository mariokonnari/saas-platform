import { useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import type { ApiClient } from "../api/client.js";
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
import type { LoginNotice } from "./login.js";
import { AuthPage } from "./page.js";

// The page an emailed link opens (auth stop 7b; ADR 0013 D1 B): `/verify#token=...` and `/reset#token=...` are the same shape, a token and
// a new password (D1: "one endpoint shape serves both verification and reset"), so they are ONE component with two configurations
// (verify.tsx and reset.tsx). What is shared cannot drift:
//   - the token comes from verify/fragment-token.ts, which took it out of the URL before the router existed (start.tsx); this page reads
//     it from memory for its own path, never from `location`;
//   - opening the page changes nothing: only the POST consumes the token (D1 rule 3);
//   - the client checks only the length bounds of packages/shared (a hint); the server's code is the answer, shown on the field, and a
//     refused password leaves the token usable (notes N221 and N227), so the person can try another;
//   - an invalid token is one alert, with the page's own way to a new link;
//   - success forgets the token and goes to the login page with a notice: no session is created (the flow table).

export interface TokenPasswordConfig {
  /** The page's own path: the token is handed out only for it. */
  path: "/verify" | "/reset";
  title: string;
  intro: string;
  submitLabel: string;
  /** The title of the alert when the password was not set. */
  failedTitle: string;
  /** When the page has no token (opened by hand, or reloaded after the scrub). */
  noToken: { title: string; message: string };
  /** Said after "This link is not valid or has expired." Absent: nothing is added. */
  deadLinkNextStep?: string;
  /** Where a new link comes from. Absent: no link (verify while public sign-up is closed, going-public stop 2). */
  newLink?: { to: string; label: string };
  send(client: ApiClient, input: { token: string; password: string }): Promise<void>;
  notice: LoginNotice;
  /**
   * Reset ends EVERY session of the account (the flow table). If this browser was signed in, the session context asks `/auth/me` again
   * before the page moves on, so it does not keep showing a session the server has just ended.
   */
  endsSessions: boolean;
}

export function TokenPasswordPage({ config }: { config: TokenPasswordConfig }) {
  const { client, session, reload } = useSession();
  const navigate = useNavigate();
  const submission = useSubmission();
  const token = useSyncExternalStore(subscribeFragmentToken, () => fragmentTokenFor(config.path));
  const [password, setPassword] = useState("");
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [formError, setFormError] = useState<{ message: string; linkDead: boolean } | undefined>();

  if (token === null) {
    return (
      <AuthPage title={config.noToken.title}>
        <Alert tone="info">{config.noToken.message}</Alert>
        {config.newLink === undefined ? null : (
          <p className="text-body">
            <Link to={config.newLink.to}>{config.newLink.label}</Link>
          </p>
        )}
      </AuthPage>
    );
  }

  const onSubmit = submission.handle(async () => {
    setFormError(undefined);
    const problem = passwordProblem(password);
    setFieldError(problem);
    if (problem !== undefined) return false;
    try {
      await config.send(client, { token, password });
    } catch (error) {
      if (error instanceof ApiError && error.kind === "password") {
        setFieldError(messageFor(error));
      } else {
        const linkDead = error instanceof ApiError && error.kind === "invalid_token";
        setFormError({
          message:
            linkDead && config.deadLinkNextStep !== undefined
              ? `${messageFor(error)} ${config.deadLinkNextStep}`
              : messageFor(error),
          linkDead,
        });
      }
      return false;
    }
    forgetFragmentToken();
    // Both updates land in one render: the gate sees "loading", not the stale session, when the login page appears.
    if (config.endsSessions && session.status === "signed-in") reload();
    void navigate("/login", { replace: true, state: { notice: config.notice } });
    return true;
  });

  return (
    <AuthPage title={config.title}>
      <p className="text-body text-muted">{config.intro}</p>
      {formError === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title={config.failedTitle}>
          {formError.message}
        </Alert>
      )}
      {formError?.linkDead === true && config.newLink !== undefined ? (
        <p className="text-body">
          <Link to={config.newLink.to}>{config.newLink.label}</Link>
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
            {config.submitLabel}
          </Button>
        </div>
      </form>
    </AuthPage>
  );
}
