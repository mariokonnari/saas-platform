import { useQuery } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { Alert } from "../components/alert.js";
import { EmptyState } from "../components/empty-state.js";
import { Link } from "../components/link.js";
import { myOrganizationsQuery } from "../queries/organizations.js";
import { MEMBERSHIP_LOST_NOTICE, organizationPage, PATHS } from "../navigation/paths.js";
import { useSession } from "../session/session.js";
import { useSignedInUser } from "../session/signed-in.js";
import { Loading, Page } from "./page.js";
import { ErrorPage } from "./states.js";

// The organization chooser (orgs-and-invites stop 6a; ADR 0011): the person's own organizations, each a link to its page, and the way to
// create one. The landing sends a person with several organizations here, and the query layer sends a person here after a membership was
// found gone (the notice below). The list says nothing about anyone else: it is GET /organizations, the person's own memberships.

const LOST =
  "That organization is not available. It may have been deleted, or you may no longer be a member.";

export function ChooserPage() {
  const { client } = useSession();
  const user = useSignedInUser();
  const location = useLocation();
  const organizations = useQuery(myOrganizationsQuery(client, user.id));
  const lost =
    typeof location.state === "object" &&
    location.state !== null &&
    (location.state as { notice?: unknown }).notice === MEMBERSHIP_LOST_NOTICE;

  if (organizations.isPending) return <Loading />;
  if (organizations.isError) {
    return (
      <ErrorPage
        title="Choose an organization"
        error={organizations.error}
        retry={() => void organizations.refetch()}
      />
    );
  }

  const list = organizations.data;
  return (
    <Page title="Choose an organization">
      {lost ? <Alert tone="info">{LOST}</Alert> : null}
      {list.length === 0 ? (
        <EmptyState
          icon="plus"
          title="No organizations yet"
          description="Create one to get started. If someone invited you, open the link in the invitation email."
          action={<Link to={PATHS.createOrganization}>Create an organization</Link>}
        />
      ) : (
        <>
          <ul className="flex flex-col gap-3" aria-label="Your organizations">
            {list.map((organization) => (
              <li key={organization.id} className="text-body wrap-anywhere">
                <Link to={organizationPage(organization.id)}>{organization.name}</Link>
              </li>
            ))}
          </ul>
          <p className="text-body">
            <Link to={PATHS.createOrganization}>Create an organization</Link>
          </p>
        </>
      )}
      <p className="text-body">
        <Link to={PATHS.account}>Your account</Link>
      </p>
    </Page>
  );
}
