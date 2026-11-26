import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { InvitationView } from "../api/client.js";
import { ApiError, messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Badge } from "../components/badge.js";
import { AppDialog, FormDialog } from "../components/dialog.js";
import { EmptyState } from "../components/empty-state.js";
import { Input } from "../components/input.js";
import { AppSelect } from "../components/select.js";
import { emailProblem } from "../forms/email.js";
import { useSubmission } from "../forms/use-submission.js";
import { can, useOrganization } from "../organizations/context.js";
import {
  invitationsQuery,
  useCreateInvitation,
  useRevokeInvitation,
} from "../queries/organizations.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { Loading, Page } from "./page.js";
import { ErrorPage } from "./states.js";

// The invitations screen (orgs-and-invites stop 6b; GET, POST and DELETE …/invitations). As every organization screen, it shows what the
// server sent and decides nothing by a role (the owner's decision N380):
//
//   no invitation:read     not in the navigation, and opened by its address a sentence and no request (R23)
//   the list               each pending invitation: the address, the role's label, its state in words (Pending, Expired, Not sent yet),
//                          the expiry; revoke (an alert dialog that starts on Cancel, R25) only where `canRevoke`
//   invite                 only with invitation:create and at least one of `invitableRoles` (never owner, D4): a dialog with the address
//                          and a Select of exactly those roles; the 409s (already a member, already invited) in words INSIDE the dialog
// Create and revoke invalidate the invitation list (queries/organizations.ts).

export const NO_INVITATIONS_ACCESS =
  "Your role in this organization does not include its invitations. Ask an owner or an admin of this organization to invite someone.";
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

function stateOf(invitation: InvitationView): string {
  if (invitation.expired) return "Expired";
  // `sent` is false until the job has set the link's token: for a moment after every invitation, and for good when the inviter could no
  // longer invite by the time the job ran (D15). The API does not tell the two apart, so the words are true for both (found in stop 7's
  // browser journey: the first words claimed the second case for every fresh invitation, note N388).
  if (!invitation.sent) return "Not sent yet";
  return "Pending";
}

interface Problems {
  email?: string;
  form?: string;
}

function InviteDialog({
  organizationId,
  roles,
  onInvited,
}: {
  organizationId: string;
  roles: readonly { id: string; label: string }[];
  onInvited: (email: string) => void;
}) {
  const { client } = useSession();
  const user = useSignedInUser();
  const create = useCreateInvitation(client, user.id, organizationId);
  const submission = useSubmission();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  // The least powerful role offered is the default (the server sends them in the roles' order, the most powerful first).
  const [role, setRole] = useState(roles[roles.length - 1]!.id);
  const [problems, setProblems] = useState<Problems>({});

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setEmail("");
      setRole(roles[roles.length - 1]!.id);
      setProblems({});
    }
  };

  const onSubmit = submission.handle(async () => {
    const problem = emailProblem(email);
    setProblems(problem === undefined ? {} : { email: problem });
    if (problem !== undefined) return false;
    try {
      await create.mutateAsync({ email: email.trim(), role });
    } catch (error) {
      if (error instanceof ApiError && error.kind === "bad_request")
        setProblems({ email: "Check the address and try again." });
      else setProblems({ form: messageFor(error) });
      return false;
    }
    setOpen(false);
    onInvited(email.trim());
    return true;
  });

  return (
    <FormDialog
      triggerLabel="Invite someone"
      title="Invite someone"
      submitLabel="Send invitation"
      pending={submission.pending}
      isOpen={open}
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
      formRef={submission.formRef}
    >
      {problems.form === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title="The invitation was not sent">
          {problems.form}
        </Alert>
      )}
      <Input
        label="Email"
        name="email"
        type="email"
        autoComplete="off"
        required
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        {...(problems.email === undefined ? {} : { error: problems.email })}
      />
      <AppSelect
        label="Role"
        options={roles.map((option) => ({ id: option.id, label: option.label }))}
        defaultSelectedKey={role}
        onSelectionChange={setRole}
      />
      <p className="text-small text-muted">
        They get an email with a link that works for 7 days. An invitation never makes someone an
        owner.
      </p>
    </FormDialog>
  );
}

export function OrganizationInvitationsPage() {
  const { client } = useSession();
  const user = useSignedInUser();
  const { organizationId, membership } = useOrganization();
  const readable = can(membership, "invitation:read");
  const invitations = useQuery({
    ...invitationsQuery(client, user.id, organizationId),
    enabled: readable,
  });
  const revoke = useRevokeInvitation(client, user.id, organizationId);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const noticeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (notice !== null) noticeRef.current?.focus();
  }, [notice]);

  if (!readable) {
    return (
      <Page title="Invitations">
        <Alert tone="info">{NO_INVITATIONS_ACCESS}</Alert>
      </Page>
    );
  }
  if (invitations.isPending) return <Loading />;
  if (invitations.isError) {
    return (
      <ErrorPage
        title="Invitations"
        error={invitations.error}
        retry={() => void invitations.refetch()}
      />
    );
  }

  const invite =
    can(membership, "invitation:create") && membership.invitableRoles.length > 0 ? (
      <InviteDialog
        organizationId={organizationId}
        roles={membership.invitableRoles}
        onInvited={(email) =>
          setNotice({ tone: "success", text: `An invitation is on its way to ${email}.` })
        }
      />
    ) : null;

  const onRevoke = (invitation: InvitationView) => {
    setNotice(null);
    revoke.mutate(invitation.id, {
      onSuccess: () =>
        setNotice({
          tone: "success",
          text: `The invitation to ${invitation.email} is revoked. Its link no longer works.`,
        }),
      onError: (error) =>
        setNotice({ tone: "error", text: `The invitation was not revoked. ${messageFor(error)}` }),
    });
  };

  return (
    <Page title="Invitations">
      {notice === null ? null : (
        <Alert ref={noticeRef} tone={notice.tone}>
          {notice.text}
        </Alert>
      )}
      {invite === null ? null : <div>{invite}</div>}
      {invitations.data.length === 0 ? (
        <EmptyState
          icon="mail"
          title="No invitations waiting"
          description="An invitation stays here until it is accepted, revoked or expired."
        />
      ) : (
        <ul aria-label="Invitations" className="flex flex-col">
          {invitations.data.map((invitation) => (
            <li key={invitation.id} className="flex flex-col gap-2 border-b border-hairline py-4">
              <span className="text-body font-medium wrap-anywhere">{invitation.email}</span>
              <div className="flex flex-wrap items-center gap-2 text-small">
                <span>Role: {invitation.roleLabel}</span>
                <Badge>{stateOf(invitation)}</Badge>
                <span className="text-muted">
                  {invitation.expired ? "Expired" : "Expires"}{" "}
                  {dateFormat.format(new Date(invitation.expiresAt))}
                </span>
              </div>
              {!invitation.sent && !invitation.expired ? (
                <p className="text-small text-muted">
                  The email is on its way. If it never arrives, the person who invited may no longer
                  be allowed to invite: revoke it and invite again.
                </p>
              ) : null}
              {invitation.canRevoke ? (
                <div>
                  <AppDialog
                    destructive
                    triggerLabel={`Revoke the invitation to ${invitation.email}`}
                    title="Revoke this invitation?"
                    closeLabel="Cancel"
                    confirm={{ label: "Revoke", onConfirm: () => onRevoke(invitation) }}
                  >
                    The link in the email stops working at once. You can invite the address again.
                  </AppDialog>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}
