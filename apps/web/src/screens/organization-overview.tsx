import { EmptyState } from "../components/empty-state.js";
import { useOrganization } from "../organizations/context.js";
import { Page } from "./page.js";

// An organization's first page (orgs-and-invites stop 6a). It renders only after the organization layout has the server's answer for the
// membership. The projects step fills it; until then it says honestly that nothing is here yet, with no action that does not exist.

export function OrganizationOverviewPage() {
  const { organization } = useOrganization();
  return (
    <Page title={organization?.name ?? "Overview"}>
      <EmptyState
        icon="plus"
        title="No projects yet"
        description="The projects of this organization will be listed here."
      />
    </Page>
  );
}
