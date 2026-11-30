import type { UseQueryResult } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import type { Me, Membership, MyOrganization } from "../api/client.js";
import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Avatar } from "../components/avatar.js";
import { Wordmark } from "../components/brand.js";
import { Link } from "../components/link.js";
import { AppMenu } from "../components/menu.js";
import { NavLink } from "../components/nav-link.js";
import { AppSelect } from "../components/select.js";
import { can } from "../organizations/context.js";
import { organizationPage, PATHS } from "../navigation/paths.js";
import { APP_NAME } from "../screens/page.js";
import { useSession } from "../session/session.js";

// The app shell (orgs-and-invites stop 6a): what frames every page of an organization.
//
//   the wordmark          the product's name (the identity, ADR 0009 amendment of 2026-11-25)
//   the switcher          a Select of the person's own organizations (choosing a value, so a Select and not a Menu: design principles
//                         section 5). Choosing one goes to that organization's first page; its address then decides, and its layout
//                         asks the server (shell/organization-layout.tsx).
//   the navigation        the organization's pages. A page is listed only when the membership holds its read permission (`can`, R23:
//                         a role that can never open it does not see it), and nothing is listed before the server answered.
//   the person            the initials avatar beside the name, and a menu: the account page, and Log out.
//
// Layout: a sidebar beside the page from the md breakpoint, and above it on a narrow screen, where every part wraps instead of scrolling
// sideways (the 390 px check, src/test/shell and the browser pass of stop 7). The sidebar is the page's <header> (a banner landmark);
// the page itself is the <main> of each screen.

const ACCOUNT = "account";
const LOG_OUT = "log-out";

function OrganizationSwitcher({
  organizationId,
  organizations,
}: {
  organizationId: string;
  organizations: UseQueryResult<MyOrganization[]>;
}) {
  const navigate = useNavigate();
  if (organizations.isPending) {
    return (
      <p role="status" className="text-small text-muted">
        Loading your organizations…
      </p>
    );
  }
  if (organizations.isError) {
    return <p className="text-small text-muted">{messageFor(organizations.error)}</p>;
  }
  const listed = organizations.data.some((organization) => organization.id === organizationId);
  return (
    <AppSelect
      // Keyed: the Select is uncontrolled, so the page of another organization starts it on that one.
      key={organizationId}
      label="Organization"
      options={organizations.data.map((organization) => ({
        id: organization.id,
        label: organization.name,
      }))}
      {...(listed ? { defaultSelectedKey: organizationId } : { placeholder: "Choose one" })}
      onSelectionChange={(id) => {
        if (id !== organizationId) void navigate(organizationPage(id));
      }}
    />
  );
}

function PersonMenu({
  user,
  onLogOutFailed,
}: {
  user: Me;
  onLogOutFailed: (message: string) => void;
}) {
  const { client, loggedOut } = useSession();
  const navigate = useNavigate();
  const inFlight = useRef(false);

  const logOut = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      await client.logout();
    } catch (failure) {
      inFlight.current = false;
      onLogOutFailed(messageFor(failure));
      return;
    }
    // The session clears the cache and the remembered organization, and the gate goes to /login (App.tsx, session/gate.tsx).
    loggedOut("here");
  };

  return (
    <div className="flex items-center gap-2">
      <Avatar name={user.name} size="medium" />
      <AppMenu
        label={user.name}
        actions={[
          { id: ACCOUNT, label: "Your account" },
          { id: LOG_OUT, label: "Log out" },
        ]}
        onAction={(id) => {
          if (id === ACCOUNT) void navigate(PATHS.account);
          if (id === LOG_OUT) void logOut();
        }}
      />
    </div>
  );
}

export function AppShell({
  user,
  organizationId,
  organizations,
  membership,
  children,
}: {
  user: Me;
  organizationId: string;
  organizations: UseQueryResult<MyOrganization[]>;
  /** The server's answer, or null while it is not known (then no page of the organization is listed). */
  membership: Membership | null;
  children: ReactNode;
}) {
  const [logOutError, setLogOutError] = useState<string | undefined>();
  const errorRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (logOutError !== undefined) errorRef.current?.focus();
  }, [logOutError]);

  return (
    // data-organization says whose pages are on the screen: what the D12 test reads (test/queries/organization-switch.test.tsx).
    <div data-organization={organizationId} className="flex min-h-screen flex-col md:flex-row">
      <header className="flex flex-col gap-6 border-b border-hairline p-4 md:w-sidebar md:shrink-0 md:border-r md:border-b-0">
        <Wordmark name={APP_NAME} />
        <OrganizationSwitcher organizationId={organizationId} organizations={organizations} />
        <nav aria-label="Organization">
          {membership === null ? null : (
            <ul className="flex flex-wrap gap-1 md:flex-col">
              <li>
                <NavLink to={organizationPage(organizationId)} end>
                  Overview
                </NavLink>
              </li>
              {can(membership, "member:read") ? (
                <li>
                  <NavLink to={organizationPage(organizationId, "members")}>Members</NavLink>
                </li>
              ) : null}
              {can(membership, "invitation:read") ? (
                <li>
                  <NavLink to={organizationPage(organizationId, "invitations")}>
                    Invitations
                  </NavLink>
                </li>
              ) : null}
              {can(membership, "settings:read") ? (
                <li>
                  <NavLink to={organizationPage(organizationId, "settings")}>Settings</NavLink>
                </li>
              ) : null}
              {can(membership, "audit:read") ? (
                <li>
                  <NavLink to={organizationPage(organizationId, "audit")}>Audit log</NavLink>
                </li>
              ) : null}
            </ul>
          )}
        </nav>
        <p className="text-body">
          <Link to={PATHS.createOrganization}>Create an organization</Link>
        </p>
        <div className="flex flex-col gap-2 md:mt-auto">
          {logOutError === undefined ? null : (
            <Alert ref={errorRef} tone="error" title="You are still logged in">
              {logOutError}
            </Alert>
          )}
          <PersonMenu user={user} onLogOutFailed={setLogOutError} />
        </div>
      </header>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
