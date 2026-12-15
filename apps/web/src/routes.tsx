import type { ReactNode } from "react";
import type { RouteObject } from "react-router";
import { AccountPage } from "./screens/account.js";
import { CheckEmailPage } from "./screens/check-email.js";
import { ChooserPage } from "./screens/chooser.js";
import { CreateOrganizationPage } from "./screens/create-organization.js";
import { ForgotPasswordPage } from "./screens/forgot-password.js";
import { LandingPage } from "./screens/landing.js";
import { LoginPage } from "./screens/login.js";
import { NotFoundPage } from "./screens/not-found.js";
import { OrganizationAuditPage } from "./screens/organization-audit.js";
import { OrganizationOverviewPage } from "./screens/organization-overview.js";
import { OrganizationInvitationsPage } from "./screens/organization-invitations.js";
import { OrganizationMembersPage } from "./screens/organization-members.js";
import { OrganizationSettingsPage } from "./screens/organization-settings.js";
import { ProjectPage } from "./screens/project.js";
import { AcceptInvitationPage } from "./screens/accept-invitation.js";
import { ResetPage } from "./screens/reset.js";
import { SignUpPage } from "./screens/sign-up.js";
import { VerifyPage } from "./screens/verify.js";
import { PATHS } from "./navigation/paths.js";
import { RequireSession, RequireSignedOut } from "./session/gate.js";
import { RequireSignUpOpen } from "./session/sign-up-open.js";
import { OrganizationLayout } from "./shell/organization-layout.js";

// The pages of the app (auth stop 7a; react-router 8.4.0, ADR 0013 D8; stop 7b added /forgot-password and /reset). One list, so a test can
// compare it with the paths the worker writes into its emails (the landing row "The links in the emails name pages that do not exist yet").
//
// Orgs-and-invites stop 6a: the ACTIVE ORGANIZATION IS IN THE PATH (ADR 0011 rule 8, "the frontend mirrors the path"):
// /organizations/:organizationId/... is the organization layout (the shell), which asks the server for the membership before any screen
// below it renders. "/" is the landing of ADR 0011: one organization goes straight to it, several to the remembered one (if it is still the
// person's) or to the chooser, none to "Create an organization".

export { MEMBERSHIP_LOST_NOTICE, organizationPage, PATHS } from "./navigation/paths.js";

const session = (page: ReactNode) => <RequireSession>{page}</RequireSession>;

export function appRoutes(): RouteObject[] {
  return [
    { path: PATHS.home, element: session(<LandingPage />) },
    {
      path: PATHS.signUp,
      // Going-public stop 2 (ADR 0016 D4): the page exists only when the server says public sign-up is open; otherwise this address is the
      // not-found page, as any other (session/sign-up-open.tsx, fail closed).
      element: (
        <RequireSignUpOpen>
          <RequireSignedOut>
            <SignUpPage />
          </RequireSignedOut>
        </RequireSignUpOpen>
      ),
    },
    { path: PATHS.checkEmail, element: <CheckEmailPage /> },
    // Not gated: a link from an email is followed whoever is signed in on this browser, and the POST, not the page, decides.
    { path: PATHS.verify, element: <VerifyPage /> },
    {
      path: PATHS.login,
      element: (
        <RequireSignedOut>
          <LoginPage />
        </RequireSignedOut>
      ),
    },
    // Not gated: harmless to a signed-in person, and the password-changed email links here for the real owner, whoever is signed in.
    { path: PATHS.forgotPassword, element: <ForgotPasswordPage /> },
    // Not gated, as /verify: an emailed link is followed whoever is signed in on this browser, and the POST decides.
    { path: PATHS.reset, element: <ResetPage /> },
    { path: PATHS.account, element: session(<AccountPage />) },
    // Not gated, as /verify (stop 6b): the invitation link is followed whoever is signed in on this browser, and the page shows what fits
    // the session it finds (accept, register, or the one message for another account); the POST decides.
    { path: PATHS.acceptInvitation, element: <AcceptInvitationPage /> },
    { path: PATHS.organizations, element: session(<ChooserPage />) },
    // Before the :organizationId route, so "new" is never read as an organization id.
    { path: PATHS.createOrganization, element: session(<CreateOrganizationPage />) },
    {
      path: `${PATHS.organizations}/:organizationId`,
      element: session(<OrganizationLayout />),
      children: [
        { index: true, element: <OrganizationOverviewPage /> },
        { path: "settings", element: <OrganizationSettingsPage /> },
        { path: "members", element: <OrganizationMembersPage /> },
        { path: "invitations", element: <OrganizationInvitationsPage /> },
        // Projects stop 4: one project of the organization (ADR 0015).
        { path: "projects/:projectId", element: <ProjectPage /> },
        // Projects stop 5: the audit log (audit:read; ADR 0015 D4 = B).
        { path: "audit", element: <OrganizationAuditPage /> },
        { path: "*", element: <NotFoundPage /> },
      ],
    },
    { path: "*", element: <NotFoundPage /> },
  ];
}
