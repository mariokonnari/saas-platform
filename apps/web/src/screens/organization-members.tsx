import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import type { MemberView } from "../api/client.js";
import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Avatar } from "../components/avatar.js";
import { Button } from "../components/button.js";
import { AppDialog } from "../components/dialog.js";
import { EmptyState } from "../components/empty-state.js";
import { AppSelect } from "../components/select.js";
import { PATHS } from "../navigation/paths.js";
import { useOrganization } from "../organizations/context.js";
import { forgetOrganizationIf } from "../organizations/last-used.js";
import {
  membersQuery,
  useChangeRole,
  useLeave,
  useRemoveMember,
} from "../queries/organizations.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { Loading, Page } from "./page.js";
import { ErrorPage } from "./states.js";

// The members screen (orgs-and-invites stop 6b; GET, PATCH and DELETE …/members, DELETE …/membership). WHAT IS SHOWN IS WHAT THE SERVER
// SENT (the owner's decision N380, option A): the web never reads, compares or branches on a role.
//
//   each row          the initials, the name, the address only when the server sent one (D13), the role's label, the joined date
//   change the role   a Select offering exactly `assignableRoles`, starting on `selectedRoleId`; a row with none shows the label only
//                     (hidden, not disabled: R23, a role that can never act on that member)
//   remove            a danger Button opening an alert dialog that starts on Cancel (R25), only where `canRemove`
//   leave             on the caller's own row: "allowed", the same confirmation; "last_owner", a disabled Button WITH its reason (R18:
//                     the person can change it, by making another member an owner)
//   refusals          a 403 or a 409 last_owner in words, in one alert that receives focus; the Select returns to the role it had
// Every change invalidates the member list (and the caller's membership after their own role changed): queries/organizations.ts.

export const LAST_OWNER_REASON =
  "You are the only owner. Make another member an owner before you leave.";
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

interface Notice {
  tone: "success" | "error";
  text: string;
}

function MemberRow({
  member,
  own,
  version,
  onRoleChange,
  onRemove,
  onLeave,
}: {
  member: MemberView;
  own: boolean;
  version: number;
  onRoleChange: (member: MemberView, roleId: string) => void;
  onRemove: (member: MemberView) => void;
  onLeave: () => void;
}) {
  return (
    <li className="flex flex-col gap-3 border-b border-hairline py-4">
      <div className="flex min-w-0 items-center gap-3">
        <Avatar name={member.name} size="medium" />
        <div className="flex min-w-0 flex-col">
          <span className="text-body font-medium wrap-anywhere">
            {own ? `${member.name} (you)` : member.name}
          </span>
          {member.email === undefined ? null : (
            <span className="text-small text-muted wrap-anywhere">{member.email}</span>
          )}
          <span className="text-small text-muted">
            Joined {dateFormat.format(new Date(member.joinedAt))}
          </span>
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        {member.assignableRoles.length === 0 ? (
          <span className="text-small">Role: {member.roleLabel}</span>
        ) : (
          <div className="min-w-0">
            <AppSelect
              // Keyed by the server's role and a version: after a refusal the Select starts again on the role the member has.
              key={`${member.selectedRoleId}-${version}`}
              label={`Role of ${member.name}`}
              options={member.assignableRoles.map((option) => ({
                id: option.id,
                label: option.label,
              }))}
              defaultSelectedKey={member.selectedRoleId}
              onSelectionChange={(id) => onRoleChange(member, id)}
            />
          </div>
        )}
        {member.canRemove ? (
          <AppDialog
            destructive
            triggerLabel={`Remove ${member.name}`}
            title={`Remove ${member.name}?`}
            closeLabel="Cancel"
            confirm={{ label: "Remove", onConfirm: () => onRemove(member) }}
          >
            They lose access to this organization at once. They can join again only with a new
            invitation.
          </AppDialog>
        ) : null}
        {member.leave === "allowed" ? (
          <AppDialog
            destructive
            triggerLabel="Leave the organization"
            title="Leave this organization?"
            closeLabel="Cancel"
            confirm={{ label: "Leave", onConfirm: onLeave }}
          >
            You lose access to it at once. You can join again only with a new invitation.
          </AppDialog>
        ) : null}
        {member.leave === "last_owner" ? (
          <Button variant="danger" disabled reason={LAST_OWNER_REASON}>
            Leave the organization
          </Button>
        ) : null}
      </div>
    </li>
  );
}

export function OrganizationMembersPage() {
  const { client } = useSession();
  const user = useSignedInUser();
  const navigate = useNavigate();
  const { organizationId } = useOrganization();
  const members = useQuery(membersQuery(client, user.id, organizationId));
  const changeRole = useChangeRole(client, user.id, organizationId);
  const remove = useRemoveMember(client, user.id, organizationId);
  const leave = useLeave(client, user.id, organizationId);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [version, setVersion] = useState(0);
  const noticeRef = useRef<HTMLDivElement | null>(null);

  // A result or a refusal is announced and receives focus (the rule of forms/use-submission.ts, for actions outside a form).
  useEffect(() => {
    if (notice !== null) noticeRef.current?.focus();
  }, [notice]);

  const fail = (error: unknown, what: string) => {
    setVersion((n) => n + 1);
    setNotice({ tone: "error", text: `${what} ${messageFor(error)}` });
  };

  const onRoleChange = (member: MemberView, roleId: string) => {
    setNotice(null);
    changeRole.mutate(
      // The id the server offered, handed back as the body; nothing here reads or compares it.
      { memberId: member.userId, body: { role: roleId } },
      {
        onSuccess: () =>
          setNotice({ tone: "success", text: `The role of ${member.name} is changed.` }),
        onError: (error) => fail(error, `The role of ${member.name} was not changed.`),
      },
    );
  };

  const onRemove = (member: MemberView) => {
    setNotice(null);
    remove.mutate(member.userId, {
      onSuccess: () =>
        setNotice({ tone: "success", text: `${member.name} is removed from the organization.` }),
      onError: (error) => fail(error, `${member.name} was not removed.`),
    });
  };

  const onLeave = () => {
    setNotice(null);
    leave.mutate(undefined, {
      onSuccess: () => {
        forgetOrganizationIf(organizationId);
        void navigate(PATHS.home, { replace: true });
      },
      onError: (error) => fail(error, "You did not leave the organization."),
    });
  };

  if (members.isPending) return <Loading />;
  if (members.isError) {
    return <ErrorPage title="Members" error={members.error} retry={() => void members.refetch()} />;
  }

  return (
    <Page title="Members">
      {notice === null ? null : (
        <Alert ref={noticeRef} tone={notice.tone}>
          {notice.text}
        </Alert>
      )}
      {members.data.length === 0 ? (
        <EmptyState
          icon="plus"
          title="No members"
          description="This organization has no members to show."
        />
      ) : (
        <ul aria-label="Members" className="flex flex-col">
          {members.data.map((member) => (
            <MemberRow
              key={member.userId}
              member={member}
              own={member.userId === user.id}
              version={version}
              onRoleChange={onRoleChange}
              onRemove={onRemove}
              onLeave={onLeave}
            />
          ))}
        </ul>
      )}
    </Page>
  );
}
