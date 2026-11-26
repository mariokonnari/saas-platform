import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Outlet, useParams } from "react-router";
import { rememberOrganization } from "../organizations/last-used.js";
import type { OrganizationContext } from "../organizations/context.js";
import { membershipQuery, myOrganizationsQuery } from "../queries/organizations.js";
import { Loading } from "../screens/page.js";
import { ErrorPage } from "../screens/states.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { AppShell } from "./app-shell.js";

// The organization layout (orgs-and-invites stop 6a): every page under /organizations/:organizationId. ADR 0011 rule 8, "the frontend mirrors
// the path": the organization is the one in the address bar, and THE SERVER IS ASKED before anything of it is shown.
//
//   1. GET …/membership for the path's organization. Until it answers, the shell shows "Loading" and no screen of the organization renders:
//      not from the cache of another organization (the keys hold the organization id, queries/keys.ts), and not because the remembered
//      organization names this id (that is a convenience, organizations/last-used.ts).
//   2. A 404 is the query layer's: it is the answer that the membership is gone, the cache is cleared and the page goes to the chooser
//      (queries/query-client.ts). Meanwhile this shows the error, never the screen.
//   3. A 200: the membership is confirmed. Only now is the organization remembered (for the landing), and the screens below render, with
//      the membership as their context (organizations/context.ts).
//
// The screens below are keyed by the organization, so a switch from A to B starts B's screens fresh: no field, no "Saved" and no error
// of A's screen survives into B's.

export function OrganizationLayout() {
  const { client } = useSession();
  const user = useSignedInUser();
  const { organizationId = "" } = useParams();
  const membership = useQuery(membershipQuery(client, user.id, organizationId));
  const organizations = useQuery(myOrganizationsQuery(client, user.id));

  const confirmed = membership.isSuccess;
  useEffect(() => {
    if (confirmed) rememberOrganization(user.id, organizationId);
  }, [confirmed, user.id, organizationId]);

  const organization =
    organizations.data?.find((candidate) => candidate.id === organizationId) ?? null;

  let content;
  if (membership.isPending) content = <Loading />;
  else if (membership.isError)
    content = (
      <ErrorPage
        title="This organization"
        error={membership.error}
        retry={() => void membership.refetch()}
      />
    );
  else {
    const context: OrganizationContext = {
      organizationId,
      organization: organization === null ? null : { id: organization.id, name: organization.name },
      membership: membership.data,
    };
    content = <Outlet key={organizationId} context={context} />;
  }

  return (
    <AppShell
      user={user}
      organizationId={organizationId}
      organizations={organizations}
      membership={membership.isSuccess ? membership.data : null}
    >
      {content}
    </AppShell>
  );
}
