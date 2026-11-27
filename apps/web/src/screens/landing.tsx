import { useQuery } from "@tanstack/react-query";
import { Navigate } from "react-router";
import { forgetOrganization, rememberedOrganization } from "../organizations/last-used.js";
import { myOrganizationsQuery } from "../queries/organizations.js";
import { organizationPage, PATHS } from "../navigation/paths.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { Loading } from "./page.js";
import { ErrorPage } from "./states.js";

// The landing after login (orgs-and-invites stop 6a; ADR 0011 "Landing after login", and the owner's decision N373 for several):
//
//   no organization          "Create an organization" (the create page; it also says that an invitation arrives as an email link)
//   exactly one              straight to it
//   several, one remembered  straight to the remembered one, ONLY if it is in the person's own list right now
//   several, none (or stale) the chooser; a remembered id that is not in the list is forgotten
//
// Whatever it picks, the organization's page asks GET …/membership before showing anything (src/shell/organization-layout.tsx): the
// remembered id only saves a click, it never lets anyone in.

export function LandingPage() {
  const { client } = useSession();
  const user = useSignedInUser();
  const organizations = useQuery(myOrganizationsQuery(client, user.id));

  if (organizations.isPending) return <Loading />;
  if (organizations.isError) {
    return (
      <ErrorPage
        title="Your organizations"
        error={organizations.error}
        retry={() => void organizations.refetch()}
      />
    );
  }

  const list = organizations.data;
  if (list.length === 0) return <Navigate to={PATHS.createOrganization} replace />;
  if (list.length === 1) return <Navigate to={organizationPage(list[0]!.id)} replace />;

  const remembered = rememberedOrganization(user.id);
  if (remembered !== null && list.some((organization) => organization.id === remembered)) {
    return <Navigate to={organizationPage(remembered)} replace />;
  }
  if (remembered !== null) forgetOrganization();
  return <Navigate to={PATHS.organizations} replace />;
}
