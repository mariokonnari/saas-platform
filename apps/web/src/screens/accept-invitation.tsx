import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import type { InvitationPreview } from "../api/client.js";
import { ApiError, INVALID_INVITATION_MESSAGE, messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { PASSWORD_HINT, passwordProblem } from "../forms/password.js";
import { useSubmission } from "../forms/use-submission.js";
import { organizationPage, PATHS } from "../navigation/paths.js";
import { queryKeys } from "../queries/keys.js";
import { markJoined } from "../queries/query-client.js";
import { useSession } from "../session/session.js";
import {
  forgetFragmentToken,
  fragmentTokenFor,
  subscribeFragmentToken,
} from "../verify/fragment-token.js";
import type { LoginNotice } from "./login.js";
import { AuthPage, Loading } from "./page.js";

// The invitation link's page, /invitations/accept#token=... (orgs-and-invites stop 6b; ADR 0014 D2 and D3, "Flows, routes and what a
// stranger learns").
//
//   the token     taken out of the address bar by THE scrub (verify/fragment-token.ts, called by start.tsx before the router exists), and
//                 read from its memory for this page's path; never from `location` (test/verify/one-scrub.test.ts holds that)
//   the preview   POST /invitations/preview: the organization's name and the role's label, nothing about the invitee or the inviter
//   signed in     "Accept invitation": POST /invitations/accept, then the organization. Another account gets ONE sentence that never names
//                 the invited address (the API never sends it)
//   signed out    register (name and password, the policy's messages): POST /invitations/register, then the login page; an address with a
//                 verified account gets the log_in_to_accept answer and a link to log in that comes BACK here (the token stays in memory)
//   a bad token   every unknown, expired, revoked, used or malformed link: the one message and nothing else, at any step
// Nothing is sent by opening the page but the preview; only accept or register use the invitation.

const LOGIN_AND_BACK = `${PATHS.login}?returnTo=${encodeURIComponent(PATHS.acceptInvitation)}`;
const REGISTERED: LoginNotice = "invitation_registered";

type Preview =
  | { status: "loading" }
  | { status: "ready"; preview: InvitationPreview }
  | { status: "invalid" }
  | { status: "failed"; error: unknown };

/** The one answer for a bad link: no organization, no role, no way to learn anything else. */
function InvalidLink() {
  return (
    <AuthPage title="This invitation cannot be used">
      <Alert tone="error">{INVALID_INVITATION_MESSAGE}</Alert>
      <p className="text-body text-muted">Ask the person who invited you for a new invitation.</p>
    </AuthPage>
  );
}

function AcceptAsSignedIn({
  token,
  preview,
  onInvalid,
}: {
  token: string;
  preview: InvitationPreview;
  onInvalid: () => void;
}) {
  const { client, session } = useSession();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const [problem, setProblem] = useState<{ text: string; member: boolean } | null>(null);
  const problemRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (problem !== null) problemRef.current?.focus();
  }, [problem]);

  const accept = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setProblem(null);
    try {
      const { organizationId } = await client.joinFromInvitation({ token });
      forgetFragmentToken();
      if (session.status === "signed-in") markJoined(queryClient, session.user.id, organizationId);
      // The caller's list of organizations is the one query this changes (stop 6b's cache rule).
      if (session.status === "signed-in")
        await queryClient.invalidateQueries({
          queryKey: queryKeys.myOrganizations(session.user.id),
        });
      void navigate(organizationPage(organizationId), { replace: true });
      return;
    } catch (error) {
      if (error instanceof ApiError && error.kind === "invalid_invitation") onInvalid();
      else
        setProblem({
          text: messageFor(error),
          member: error instanceof ApiError && error.kind === "already_member",
        });
    }
    inFlight.current = false;
    setPending(false);
  };

  return (
    <AuthPage title={`Join ${preview.organizationName}`}>
      <p className="text-body wrap-anywhere">
        You are invited to join {preview.organizationName} as {preview.roleLabel}.
      </p>
      {problem === null ? null : (
        <Alert ref={problemRef} tone="error" title="The invitation was not accepted">
          {problem.text}
        </Alert>
      )}
      {problem?.member === true ? (
        <p className="text-body">
          <Link to={PATHS.home}>Go to your organizations</Link>
        </p>
      ) : (
        <div>
          <Button variant="primary" loading={pending} onClick={() => void accept()}>
            Accept invitation
          </Button>
        </div>
      )}
    </AuthPage>
  );
}

interface Problems {
  name?: string;
  password?: string;
  form?: string;
  logIn?: boolean;
}

function RegisterAsSignedOut({
  token,
  preview,
  onInvalid,
}: {
  token: string;
  preview: InvitationPreview;
  onInvalid: () => void;
}) {
  const { client } = useSession();
  const navigate = useNavigate();
  const submission = useSubmission();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [problems, setProblems] = useState<Problems>({});

  const onSubmit = submission.handle(async () => {
    const found: Problems = {};
    if (name.trim() === "") found.name = "Enter your name.";
    const passwordIssue = passwordProblem(password);
    if (passwordIssue !== undefined) found.password = passwordIssue;
    setProblems(found);
    if (Object.keys(found).length > 0) return false;
    try {
      await client.registerFromInvitation({ token, name: name.trim(), password });
    } catch (error) {
      if (error instanceof ApiError && error.kind === "invalid_invitation") {
        onInvalid();
        return false;
      }
      if (error instanceof ApiError && error.kind === "password")
        setProblems({ password: messageFor(error) });
      else if (error instanceof ApiError && error.kind === "log_in_to_accept")
        setProblems({ form: messageFor(error), logIn: true });
      else setProblems({ form: messageFor(error) });
      return false;
    }
    forgetFragmentToken();
    void navigate(PATHS.login, { replace: true, state: { notice: REGISTERED } });
    return true;
  });

  return (
    <AuthPage title={`Join ${preview.organizationName}`}>
      <p className="text-body wrap-anywhere">
        You are invited to join {preview.organizationName} as {preview.roleLabel}. Create your
        account to accept.
      </p>
      {problems.form === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title="The account was not created">
          {problems.form}
        </Alert>
      )}
      {problems.logIn === true ? (
        <p className="text-body">
          <Link to={LOGIN_AND_BACK}>Log in to accept the invitation</Link>
        </p>
      ) : null}
      <form ref={submission.formRef} noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
        <Input
          label="Name"
          name="name"
          autoComplete="name"
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
          {...(problems.name === undefined ? {} : { error: problems.name })}
        />
        <Input
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          hint={PASSWORD_HINT}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          {...(problems.password === undefined ? {} : { error: problems.password })}
        />
        <div>
          <Button type="submit" variant="primary" loading={submission.pending}>
            Create account and join
          </Button>
        </div>
      </form>
      <p className="text-body">
        Already have an account? <Link to={LOGIN_AND_BACK}>Log in to accept</Link>
      </p>
    </AuthPage>
  );
}

export function AcceptInvitationPage() {
  const { client, session } = useSession();
  const token = useSyncExternalStore(subscribeFragmentToken, () =>
    fragmentTokenFor(PATHS.acceptInvitation),
  );
  const [preview, setPreview] = useState<Preview>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (token === null) return;
    let active = true;
    setPreview({ status: "loading" });
    client.fetchInvitationPreview({ token }).then(
      (found) => active && setPreview({ status: "ready", preview: found }),
      (error: unknown) =>
        active &&
        setPreview(
          error instanceof ApiError && error.kind === "invalid_invitation"
            ? { status: "invalid" }
            : { status: "failed", error },
        ),
    );
    return () => {
      active = false;
    };
  }, [client, token, attempt]);

  if (token === null) {
    return (
      <AuthPage title="Open your invitation">
        <Alert tone="info">
          Open the link in your invitation email again. If it does not work, ask for a new
          invitation.
        </Alert>
      </AuthPage>
    );
  }
  const invalid = () => setPreview({ status: "invalid" });
  if (preview.status === "invalid") return <InvalidLink />;
  if (preview.status === "loading" || session.status === "loading") return <Loading />;
  if (preview.status === "failed") {
    return (
      <AuthPage title="The invitation could not be opened">
        <Alert tone="error">{messageFor(preview.error)}</Alert>
        <div>
          <Button variant="primary" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
        </div>
      </AuthPage>
    );
  }
  if (session.status === "signed-in") {
    return <AcceptAsSignedIn token={token} preview={preview.preview} onInvalid={invalid} />;
  }
  return <RegisterAsSignedOut token={token} preview={preview.preview} onInvalid={invalid} />;
}
