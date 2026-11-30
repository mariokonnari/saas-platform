// The paths of the app's pages (auth stop 7a; moved here from routes.tsx in orgs-and-invites stop 6a, so a screen can name a page without
// importing the route table that imports the screens). routes.tsx re-exports them.

export const PATHS = {
  home: "/",
  signUp: "/sign-up",
  checkEmail: "/check-email",
  verify: "/verify",
  login: "/login",
  forgotPassword: "/forgot-password",
  reset: "/reset",
  account: "/account",
  organizations: "/organizations",
  createOrganization: "/organizations/new",
  /** The invitation email's link, `/invitations/accept#token=...` (stop 6b; the worker writes it, ADR 0014). */
  acceptInvitation: "/invitations/accept",
} as const;

/** The pages of one organization below its overview. */
export type OrganizationSubpage = "settings" | "members" | "invitations" | "audit";

/** The path of a page of one organization: the overview, or a page below it. */
export const organizationPage = (organizationId: string, page?: OrganizationSubpage): string =>
  `${PATHS.organizations}/${encodeURIComponent(organizationId)}${page === undefined ? "" : `/${page}`}`;

/** The page of one project of one organization (projects stop 4). */
export const projectPage = (organizationId: string, projectId: string): string =>
  `${organizationPage(organizationId)}/projects/${encodeURIComponent(projectId)}`;

/** The router state the chooser reads when the query layer found a membership gone (src/start.tsx). */
export const MEMBERSHIP_LOST_NOTICE = "membership_lost";
