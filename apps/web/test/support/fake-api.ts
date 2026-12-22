import { randomBytes, randomUUID } from "node:crypto";
import {
  AUDIT_EVENTS,
  auditEventsQuerySchema,
  authorize,
  countOwners,
  createProjectBodySchema,
  holdsAtSomeScope,
  INVITATION_ROLES,
  invitationPreviewView,
  invitationView,
  mayChangeRole,
  mayInvite,
  mayRemoveMember,
  mayRevokeInvitation,
  memberListView,
  membershipView,
  projectView,
  removesLastOwner,
  renameProjectBodySchema,
  type AuditAction,
  type AuditEventsResponse,
  type Role,
} from "@saas/shared";

// A fake of the auth API for the web tests (auth stop 7a; stop 7b added forgot, resend, reset, change password and logout-all). It answers
// like the real routes of ADR 0013 (the bodies, the statuses, the error shape of the stop-4 amendment) and RECORDS every request, so a test
// can read exactly what the client sent: the method, the path, the headers, the body, and the fetch options (credentials, cache, redirect).
//
// The CSRF rule is the real one's (apps/api/src/auth/routes.ts): a session route needs the token of the CURRENT session. Login and change
// password make a new session with a new token, so after them the old token is refused with 403 csrf_rejected, as the real API refuses it.
//
// Every value that stands for a secret (the CSRF token, the verification token, the password) is generated here at run time (CLAUDE.md
// rule 15): no test file holds one as a literal.
//
// Orgs-and-invites stop 6a: the organization routes of stop 5 the web uses (list, create, membership, settings read and rename). The fake
// holds organizations and the account's membership in each, and answers as the real group does: a session first (401), then the ONE 404
// for an organization the account is not a member of (or that does not exist), then the permission (403), computed by the real
// `membershipView` and `authorize` of packages/shared from the role, so a test sees exactly the permissions the server would send.
//
// Stop 6b: the members, the invitations and the three invitation-link routes, each answered as the real route does: the view builders of
// packages/shared build every body (the labels and the actions, N380), and every refusal is decided by the shared rules (403), the
// last-owner rule (409 last_owner), and the invitation's own state (409 already_member, invitation_pending, log_in_to_accept; 400
// invalid_or_expired_invitation; 403 invitation_for_another_account). The fake decides what the server would; the screen only shows it.
//
// Projects stop 4: the five project routes (ADR 0015), answered with the REAL request schemas and the REAL `projectView`, so every row's
// `createdByYou`, `canRename` and `canDelete` are the shared rules'. The lesson of N394 (the fake was kinder than the server): the defaults
// here are deliberately the UNKIND case. An organization has NO project until a test adds one; `addProject` makes a project created by
// SOMEONE ELSE unless the test says the account made it, so a member sees rows without rename; a name already held in the organization is
// a 409 project_name_taken on create and on rename, compared exactly as the database does (case-sensitive).
//
// Projects stop 5: the audit log's read, `GET …/audit-events`, answered as the real route does: audit:read or the 403; the query string
// checked by the REAL `auditEventsQuerySchema` (an unknown or repeated parameter is the one 400), the cursor checked as the data layer
// checks it (base64url of "time|id", re-encoded equal, or the 400); newest first by (occurredAt, id); 50 a page unless `limit`; the
// filters applied on EVERY page, because the cursor holds a position and not the filters (a client that drops them on "Load more" gets
// the unfiltered next page, as from the real route). The defaults are the UNKIND case (N394): `addAuditEvent` makes an event whose actor
// is a FORMER member whose snapshot has EXPIRED, and whose target is EXPIRED (a person or an invitation) or a project that is NOT in the
// list (a deleted project), unless the test says otherwise. A system actor is one option away. The fake's own writes (a project created
// through it) do NOT add events: a test adds the events it reads.

export interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  credentials: RequestCredentials | undefined;
  cache: RequestCache | undefined;
  redirect: RequestRedirect | undefined;
}

export type Handler = (request: Recorded) => Response | Promise<Response>;

/** 32 random bytes as base64url: 43 characters, the shape of a real CSRF token or session id. */
export const randomToken = (): string => randomBytes(32).toString("base64url");

/** A password that passes the length bounds, different every run. */
export const randomPassword = (): string => `pw-${randomBytes(12).toString("hex")}`;

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

export const errorBody = (code: string) => ({
  error: { code, message: "fixed message" },
  requestId: randomUUID(),
});

export interface FakePerson {
  userId: string;
  name: string;
  email: string;
  role: Role;
  createdAt: string;
}

export interface FakeInvitation {
  id: string;
  email: string;
  role: (typeof INVITATION_ROLES)[number];
  invitedByUserId: string;
  createdAt: string;
  expiresAt: string;
  sent: boolean;
  expired: boolean;
  /** The token of its link, generated per invitation (rule 15). */
  token: string;
}

export interface FakeOrganization {
  id: string;
  name: string;
  createdAt: string;
  /** The account's role here, or null when the account is not (or no longer) a member. */
  role: Role | null;
  /** The OTHER members (the account is the `role` above). */
  others: FakePerson[];
  invitations: FakeInvitation[];
  /** Its projects, oldest first. None by default (the unkind case, N394). */
  projects: FakeProject[];
  /** Its audit events, in the order they were added (read newest first). None by default. */
  auditEvents: FakeAuditEvent[];
}

export type FakeAuditEvent = AuditEventsResponse["events"][number];

/** Who caused an event: a member, the account, the system (by its label), or the unkind default (a former member, details expired). */
export type FakeAuditActor = FakePerson | "account" | { system: string } | "expired";
/** What an event is about: a project of the list, a person, an invitation's address, or the unkind default for the action's target. */
export type FakeAuditTarget = FakeProject | FakePerson | { invitationEmail: string } | "expired";

export interface FakeProject {
  id: string;
  name: string;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface FakeApi {
  fetch: typeof fetch;
  requests: Recorded[];
  /** The account the fake knows. Its verification token and password are generated per instance. */
  account: {
    id: string;
    name: string;
    email: string;
    verifyToken: string;
    resetToken: string;
    password: string | null;
  };
  /** The CSRF token the fake hands out at login and /auth/me, and requires on a session route. */
  csrfToken: string;
  signedIn: boolean;
  /**
   * Whether public sign-up is open (going-public stop 2; SIGNUP_ENABLED, ADR 0016 D4). Open by default, as the real API outside
   * production; closed, `GET /auth/options` says `signUp: false` and `POST /auth/sign-up` is the generic 404 (the route is not registered).
   */
  signUpOpen: boolean;
  /** The organizations the fake knows (the account is a member of those with a role). */
  organizations: FakeOrganization[];
  /** Adds an organization of which the account is a member with `role` (null: an organization the account is not in). */
  addOrganization(name: string, role?: Role | null): FakeOrganization;
  /** Adds another member to an organization. */
  addMember(organization: FakeOrganization, name: string, role: Role): FakePerson;
  /** Adds a pending invitation (sent, not expired, unless told otherwise). */
  addInvitation(
    organization: FakeOrganization,
    invitation: {
      email: string;
      role: (typeof INVITATION_ROLES)[number];
      sent?: boolean;
      expired?: boolean;
    },
  ): FakeInvitation;
  /**
   * Adds a project. By default it was created by SOMEONE ELSE (a user id that is not the account's), the unkind case of N394: pass
   * `{ byAccount: true }` for one the account created, or `{ by }` for a given member.
   */
  addProject(
    organization: FakeOrganization,
    name: string,
    options?: { byAccount?: boolean; by?: FakePerson },
  ): FakeProject;
  /**
   * Adds an audit event (newest so far, a minute after the one before unless `at` is given). By default the actor is a FORMER member whose
   * details have expired, and the target is the unkind case for the action: an expired person or invitation, or a project id that is not
   * in the list (a deleted project). `at` is an ISO instant; it is stored with six fractional digits, as the database's text is.
   */
  addAuditEvent(
    organization: FakeOrganization,
    action: AuditAction,
    options?: { actor?: FakeAuditActor; target?: FakeAuditTarget; at?: string },
  ): FakeAuditEvent;
  /** Replace the answer of one route, for example `override("POST /auth/login", () => json(503, ...))`. */
  override(route: string, handler: Handler): void;
  /** The requests to one route. */
  to(route: string): Recorded[];
}

export function createFakeApi(): FakeApi {
  const overrides = new Map<string, Handler>();
  const requests: Recorded[] = [];
  const account = {
    id: randomUUID(),
    name: "Ada Example",
    email: "ada@example.test",
    verifyToken: randomToken(),
    resetToken: randomToken(),
    password: null as string | null,
  };

  const organizations: FakeOrganization[] = [];
  const api: FakeApi = {
    requests,
    account,
    organizations,
    addOrganization: (name, role = "owner") => {
      const organization: FakeOrganization = {
        id: randomUUID(),
        name,
        createdAt: new Date().toISOString(),
        role,
        others: [],
        invitations: [],
        projects: [],
        auditEvents: [],
      };
      organizations.push(organization);
      return organization;
    },
    addMember: (organization, name, role) => {
      const person: FakePerson = {
        userId: randomUUID(),
        name,
        email: `${name.toLowerCase().replace(/[^a-z]+/g, ".")}-${randomBytes(3).toString("hex")}@example.test`,
        role,
        createdAt: new Date().toISOString(),
      };
      organization.others.push(person);
      return person;
    },
    addInvitation: (organization, invitation) => {
      const created: FakeInvitation = {
        id: randomUUID(),
        email: invitation.email,
        role: invitation.role,
        invitedByUserId: account.id,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
        sent: invitation.sent ?? true,
        expired: invitation.expired ?? false,
        token: randomToken(),
      };
      organization.invitations.push(created);
      return created;
    },
    addProject: (organization, name, options = {}) => {
      const at = new Date(Date.now() + organization.projects.length).toISOString();
      const project: FakeProject = {
        id: randomUUID(),
        name,
        createdByUserId:
          options.byAccount === true ? account.id : (options.by?.userId ?? randomUUID()),
        createdAt: at,
        updatedAt: at,
      };
      organization.projects.push(project);
      return project;
    },
    addAuditEvent: (organization, action, options = {}) => {
      const event = buildAuditEvent(organization, action, options);
      organization.auditEvents.push(event);
      return event;
    },
    csrfToken: randomToken(),
    signedIn: false,
    signUpOpen: true,
    override: (route, handler) => void overrides.set(route, handler),
    to: (route) => requests.filter((r) => `${r.method} ${r.path}` === route),
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
      const recorded: Recorded = {
        method: init?.method ?? "GET",
        path: url,
        headers,
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : init?.body,
        credentials: init?.credentials,
        cache: init?.cache,
        redirect: init?.redirect,
      };
      requests.push(recorded);
      const route = `${recorded.method} ${recorded.path.replace(/^\/api/, "")}`;
      // An override is found by the route as sent, or by its path without the query string.
      const override = overrides.get(route) ?? overrides.get(route.split("?")[0]!);
      if (override !== undefined) return override(recorded);
      return answer(route, recorded);
    },
  };

  const me = () => ({
    user: { id: account.id, name: account.name, email: account.email, emailVerifiedAt: null },
    csrfToken: api.csrfToken,
    // A real account (going-public stop 6.2): the demo screens come in 6.4.
    demo: null,
  });
  const sessionOk = (r: Recorded) => api.signedIn && r.headers["x-csrf-token"] === api.csrfToken;
  let resetUsed = false;

  function answer(route: string, r: Recorded): Response {
    const body = (r.body ?? {}) as Record<string, unknown>;
    switch (route) {
      case "GET /auth/me":
        return api.signedIn ? json(200, me()) : json(401, errorBody("unauthorized"));
      case "GET /auth/options":
        return json(200, { signUp: api.signUpOpen, demo: false });
      case "POST /auth/sign-up":
        return api.signUpOpen
          ? json(202, { status: "check_email" })
          : json(404, errorBody("not_found"));
      case "POST /auth/verify":
        if (body["token"] !== account.verifyToken || account.password !== null)
          return json(400, errorBody("invalid_or_expired_token"));
        account.password = String(body["password"]);
        return json(200, { status: "verified" });
      case "POST /auth/login":
        if (
          body["email"] !== account.email ||
          account.password === null ||
          body["password"] !== account.password
        )
          return json(401, errorBody("invalid_credentials"));
        api.signedIn = true;
        api.csrfToken = randomToken();
        return json(200, me());
      case "POST /auth/logout":
        if (!api.signedIn) return json(401, errorBody("unauthorized"));
        if (!sessionOk(r)) return json(403, errorBody("csrf_rejected"));
        api.signedIn = false;
        return new Response(null, { status: 204 });
      case "POST /auth/logout-all":
        if (!api.signedIn) return json(401, errorBody("unauthorized"));
        if (!sessionOk(r)) return json(403, errorBody("csrf_rejected"));
        api.signedIn = false;
        return new Response(null, { status: 204 });
      case "POST /auth/forgot-password":
      case "POST /auth/resend-verification":
        return json(202, { status: "check_email" });
      case "POST /auth/reset-password":
        if (body["token"] !== account.resetToken || resetUsed)
          return json(400, errorBody("invalid_or_expired_token"));
        resetUsed = true;
        account.password = String(body["password"]);
        api.signedIn = false; // every session of the account is deleted
        return json(200, { status: "password_reset" });
      case "POST /auth/change-password":
        if (!api.signedIn) return json(401, errorBody("unauthorized"));
        if (!sessionOk(r)) return json(403, errorBody("csrf_rejected"));
        if (account.password === null || body["currentPassword"] !== account.password)
          return json(400, errorBody("invalid_current_password"));
        account.password = String(body["newPassword"]);
        api.csrfToken = randomToken(); // the session is rotated: the old token belongs to a session that no longer exists
        return json(200, { csrfToken: api.csrfToken });
      default:
        return organizationRoute(route, r, body);
    }
  }

  const ORGANIZATION_ROUTE =
    /^(GET|PATCH|DELETE|POST) \/organizations\/([^/]+)\/(membership|settings|members|invitations|projects|audit-events)(?:\/([^/]+))?$/;
  const notFound = () => json(404, errorBody("not_found"));
  const noContent = () => new Response(null, { status: 204 });
  const invalidInvitation = () => json(400, errorBody("invalid_or_expired_invitation"));

  /** Every member of an organization as the data layer gives them: the account (if a member) and the others. */
  const rowsOf = (organization: FakeOrganization) => [
    ...(organization.role === null
      ? []
      : [
          {
            userId: account.id,
            role: organization.role,
            createdAt: new Date(organization.createdAt),
            user: { name: account.name, email: account.email },
          },
        ]),
    ...organization.others.map((person) => ({
      userId: person.userId,
      role: person.role,
      createdAt: new Date(person.createdAt),
      user: { name: person.name, email: person.email },
    })),
  ];
  const ownersOf = (organization: FakeOrganization) =>
    countOwners(rowsOf(organization).map((row) => row.role));
  const invitationBody = (invitation: FakeInvitation, actor: { userId: string; role: Role }) =>
    invitationView(
      {
        ...invitation,
        createdAt: new Date(invitation.createdAt),
        expiresAt: new Date(invitation.expiresAt),
      },
      actor,
    );
  const findInvitation = (token: unknown) => {
    for (const organization of organizations) {
      const found = organization.invitations.find(
        (invitation) =>
          typeof token === "string" && invitation.token === token && !invitation.expired,
      );
      if (found !== undefined) return { organization, invitation: found };
    }
    return null;
  };

  function organizationRoute(route: string, r: Recorded, body: Record<string, unknown>): Response {
    if (route === "GET /organizations") {
      if (!api.signedIn) return json(401, errorBody("unauthorized"));
      return json(200, {
        organizations: organizations
          .filter((organization) => organization.role !== null)
          .map((organization) => ({
            id: organization.id,
            name: organization.name,
            role: organization.role,
            joinedAt: organization.createdAt,
          })),
      });
    }
    if (route === "POST /organizations") {
      if (!api.signedIn) return json(401, errorBody("unauthorized"));
      if (!sessionOk(r)) return json(403, errorBody("csrf_rejected"));
      const name = typeof body["name"] === "string" ? body["name"].trim() : "";
      if (name === "" || name.length > 200) return json(400, errorBody("bad_request"));
      const created = api.addOrganization(name, "owner");
      return json(201, {
        id: created.id,
        name: created.name,
        createdAt: created.createdAt,
        updatedAt: created.createdAt,
      });
    }
    if (route === "POST /invitations/preview") {
      const found = findInvitation(body["token"]);
      if (found === null) return invalidInvitation();
      return json(
        200,
        invitationPreviewView({
          organizationName: found.organization.name,
          role: found.invitation.role,
        }),
      );
    }
    if (route === "POST /invitations/accept") {
      if (!api.signedIn) return json(401, errorBody("unauthorized"));
      if (!sessionOk(r)) return json(403, errorBody("csrf_rejected"));
      const found = findInvitation(body["token"]);
      if (found === null) return invalidInvitation();
      if (found.invitation.email !== account.email)
        return json(403, errorBody("invitation_for_another_account"));
      if (found.organization.role !== null) return json(409, errorBody("already_member"));
      found.organization.role = found.invitation.role;
      found.organization.invitations = found.organization.invitations.filter(
        (invitation) => invitation !== found.invitation,
      );
      return json(200, { organizationId: found.organization.id });
    }
    if (route === "POST /invitations/register") {
      const password = typeof body["password"] === "string" ? body["password"] : "";
      if (password.length < 12) return json(400, errorBody("password_too_short"));
      const found = findInvitation(body["token"]);
      if (found === null) return invalidInvitation();
      // The fake knows one account: an invitation to its address with a password set is a verified account (log in, then accept).
      if (found.invitation.email === account.email && account.password !== null)
        return json(409, errorBody("log_in_to_accept"));
      if (found.invitation.email === account.email) {
        account.password = password;
        account.name = typeof body["name"] === "string" ? body["name"] : account.name;
        found.organization.role = found.invitation.role;
      } else {
        found.organization.others.push({
          userId: randomUUID(),
          name: String(body["name"]),
          email: found.invitation.email,
          role: found.invitation.role,
          createdAt: new Date().toISOString(),
        });
      }
      found.organization.invitations = found.organization.invitations.filter(
        (invitation) => invitation !== found.invitation,
      );
      return json(201, { status: "registered" });
    }
    // The query string is read by the route that has one (the audit log); the others ignore it, as the real routes do.
    const queryAt = route.indexOf("?");
    const search = queryAt < 0 ? "" : route.slice(queryAt + 1);
    const match = ORGANIZATION_ROUTE.exec(queryAt < 0 ? route : route.slice(0, queryAt));
    if (match === null) return notFound();
    const [, method, id, page, item] = match;
    if (!api.signedIn) return json(401, errorBody("unauthorized"));
    // The path's id arrives encoded, as the client sends it (src/api/client.ts, organizationPath).
    let decoded: string;
    let decodedItem: string | undefined;
    try {
      decoded = decodeURIComponent(id!);
      decodedItem = item === undefined ? undefined : decodeURIComponent(item);
    } catch {
      return notFound();
    }
    const organization = organizations.find((o) => o.id === decoded);
    if (organization === undefined || organization.role === null) return notFound();
    const actor = { userId: account.id, role: organization.role };
    const write = method !== "GET";
    if (write && !sessionOk(r)) return json(403, errorBody("csrf_rejected"));

    if (page === "membership" && method === "GET" && decodedItem === undefined) {
      return json(200, membershipView({ organizationId: organization.id, ...actor }));
    }
    if (page === "membership" && method === "DELETE" && decodedItem === undefined) {
      if (!authorize(actor, "member:leave")) return json(403, errorBody("forbidden"));
      if (removesLastOwner(organization.role, null, ownersOf(organization)))
        return json(409, errorBody("last_owner"));
      organization.role = null;
      return noContent();
    }
    if (page === "settings" && method === "GET") {
      if (!authorize(actor, "settings:read")) return json(403, errorBody("forbidden"));
      return json(200, { name: organization.name });
    }
    if (page === "settings" && method === "PATCH") {
      if (!authorize(actor, "settings:update")) return json(403, errorBody("forbidden"));
      const name = typeof body["name"] === "string" ? body["name"].trim() : "";
      if (name === "" || name.length > 200) return json(400, errorBody("bad_request"));
      organization.name = name;
      return noContent();
    }
    if (page === "members" && method === "GET" && decodedItem === undefined) {
      if (!authorize(actor, "member:read")) return json(403, errorBody("forbidden"));
      return json(200, { members: memberListView(rowsOf(organization), actor) });
    }
    if (page === "members" && decodedItem !== undefined) {
      const permission = method === "PATCH" ? "member:update_role" : "member:remove";
      if (!authorize(actor, permission)) return json(403, errorBody("forbidden"));
      const own = decodedItem === account.id;
      const other = organization.others.find((person) => person.userId === decodedItem);
      if (!own && other === undefined) return notFound();
      const targetRole = own ? organization.role : other!.role;
      if (method === "PATCH") {
        const newRole = body["role"] as Role;
        if (!mayChangeRole(actor.role, targetRole, newRole))
          return json(403, errorBody("forbidden"));
        if (removesLastOwner(targetRole, newRole, ownersOf(organization)))
          return json(409, errorBody("last_owner"));
        if (own) organization.role = newRole;
        else other!.role = newRole;
        return noContent();
      }
      if (method === "DELETE") {
        if (own || !mayRemoveMember(actor.role, targetRole))
          return json(403, errorBody("forbidden"));
        organization.others = organization.others.filter((person) => person !== other);
        return noContent();
      }
    }
    if (page === "projects") return projectRoute(organization, actor, method!, decodedItem, body);
    if (page === "audit-events" && method === "GET" && decodedItem === undefined)
      return auditRoute(organization, actor, search);
    if (page === "invitations" && method === "GET" && decodedItem === undefined) {
      if (!authorize(actor, "invitation:read")) return json(403, errorBody("forbidden"));
      return json(200, {
        invitations: organization.invitations.map((invitation) =>
          invitationBody(invitation, actor),
        ),
      });
    }
    if (page === "invitations" && method === "POST" && decodedItem === undefined) {
      if (!authorize(actor, "invitation:create")) return json(403, errorBody("forbidden"));
      const email = typeof body["email"] === "string" ? body["email"].trim() : "";
      const role = body["role"];
      if (email.length < 3 || !(INVITATION_ROLES as readonly unknown[]).includes(role))
        return json(400, errorBody("bad_request"));
      if (!mayInvite(actor.role, role as Role)) return json(403, errorBody("forbidden"));
      const members = rowsOf(organization).map((row) => row.user.email.toLowerCase());
      if (members.includes(email.toLowerCase())) return json(409, errorBody("already_member"));
      if (organization.invitations.some((i) => i.email.toLowerCase() === email.toLowerCase()))
        return json(409, errorBody("invitation_pending"));
      const created = api.addInvitation(organization, {
        email,
        role: role as (typeof INVITATION_ROLES)[number],
      });
      return json(201, invitationBody(created, actor));
    }
    if (page === "invitations" && method === "DELETE" && decodedItem !== undefined) {
      if (!authorize(actor, "invitation:revoke")) return json(403, errorBody("forbidden"));
      const invitation = organization.invitations.find((i) => i.id === decodedItem);
      if (invitation === undefined) return notFound();
      if (!mayRevokeInvitation(actor.role, invitation.role))
        return json(403, errorBody("forbidden"));
      organization.invitations = organization.invitations.filter((i) => i !== invitation);
      return noContent();
    }
    return notFound();
  }

  /** The project routes of stop 3, as the real group answers them: the hook's permission (403), then the row (404), then the rules. */
  function projectRoute(
    organization: FakeOrganization,
    actor: { userId: string; role: Role },
    method: string,
    item: string | undefined,
    body: Record<string, unknown>,
  ): Response {
    const view = (project: FakeProject) =>
      projectView(
        {
          ...project,
          createdAt: new Date(project.createdAt),
          updatedAt: new Date(project.updatedAt),
        },
        actor,
      );
    const taken = (name: string, except?: FakeProject) =>
      organization.projects.some((project) => project !== except && project.name === name);
    if (item === undefined && method === "GET") {
      if (!authorize(actor, "project:read")) return json(403, errorBody("forbidden"));
      return json(200, { projects: organization.projects.map(view) });
    }
    if (item === undefined && method === "POST") {
      if (!authorize(actor, "project:create")) return json(403, errorBody("forbidden"));
      const parsed = createProjectBodySchema.safeParse(body);
      if (!parsed.success) return json(400, errorBody("bad_request"));
      if (taken(parsed.data.name)) return json(409, errorBody("project_name_taken"));
      const created = api.addProject(organization, parsed.data.name, { byAccount: true });
      return json(201, view(created));
    }
    if (item === undefined) return notFound();
    const permission =
      method === "GET"
        ? "project:read"
        : method === "PATCH"
          ? "project:update:own"
          : "project:delete";
    // The hook: an own-scoped permission is asked at SOME scope (holdsAtSomeScope), the others with authorize.
    const admitted =
      method === "PATCH" ? holdsAtSomeScope(actor.role, permission) : authorize(actor, permission);
    if (!admitted) return json(403, errorBody("forbidden"));
    if (method === "PATCH") {
      const parsed = renameProjectBodySchema.safeParse(body);
      if (!parsed.success) return json(400, errorBody("bad_request"));
      const project = organization.projects.find((p) => p.id === item);
      if (project === undefined) return notFound();
      if (!authorize(actor, permission, { createdByUserId: project.createdByUserId }))
        return json(403, errorBody("forbidden"));
      if (taken(parsed.data.name, project)) return json(409, errorBody("project_name_taken"));
      project.name = parsed.data.name;
      project.updatedAt = new Date(Date.now() + 1000).toISOString();
      return json(200, view(project));
    }
    const project = organization.projects.find((p) => p.id === item);
    if (project === undefined) return notFound();
    if (method === "GET") return json(200, view(project));
    if (method === "DELETE") {
      organization.projects = organization.projects.filter((p) => p !== project);
      return noContent();
    }
    return notFound();
  }

  // ---- The audit log (projects stop 5) ----------------------------------------------------------------------------------------------

  let auditClock = Date.UTC(2026, 10, 2, 9, 0, 0);
  /** An instant as the database's text: UTC with six fractional digits. */
  const sixDigits = (iso: string) => {
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) throw new Error(`not an instant: ${iso}`);
    return at.toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
  };
  const snapshot = (person: { name: string; email: string }) => ({
    email: person.email,
    displayName: person.name,
  });

  function buildAuditEvent(
    organization: FakeOrganization,
    action: AuditAction,
    options: { actor?: FakeAuditActor; target?: FakeAuditTarget; at?: string },
  ): FakeAuditEvent {
    if (options.at === undefined) auditClock += 60_000;
    const occurredAt = sixDigits(options.at ?? new Date(auditClock).toISOString());
    const who = options.actor ?? "expired";
    let actor: FakeAuditEvent["actor"];
    if (who === "expired")
      actor = {
        type: "user",
        userId: randomUUID(),
        label: null,
        role: "member",
        details: "expired",
      };
    else if (who === "account")
      actor = {
        type: "user",
        userId: account.id,
        label: null,
        role: organization.role,
        details: snapshot(account),
      };
    else if ("system" in who)
      actor = { type: "system", userId: null, label: who.system, role: null, details: null };
    else
      actor = {
        type: "user",
        userId: who.userId,
        label: null,
        role: who.role,
        details: snapshot(who),
      };
    const kind = AUDIT_EVENTS[action].target;
    const what = options.target ?? "expired";
    let target: FakeAuditEvent["target"];
    if (kind === "organization") target = { type: kind, id: organization.id, details: null };
    else if (kind === "project")
      // The unkind default: an id that is in no list, so the screen must say "a deleted project".
      target = {
        type: kind,
        id: what !== "expired" && "createdByUserId" in what ? what.id : randomUUID(),
        details: null,
      };
    else if (what === "expired") target = { type: kind, id: randomUUID(), details: "expired" };
    else if ("invitationEmail" in what)
      target = {
        type: kind,
        id: randomUUID(),
        details: { email: what.invitationEmail, displayName: null },
      };
    else if ("userId" in what) target = { type: kind, id: what.userId, details: snapshot(what) };
    else throw new Error(`a ${kind} target cannot be a project`);
    return {
      id: randomUUID(),
      organizationId: organization.id,
      occurredAt,
      action,
      actor,
      target,
      metadata: {},
      correlationId: randomUUID(),
    };
  }

  /** The cursor of an event's position, as the data layer makes it: base64url of "time|id". */
  const encodeCursor = (event: FakeAuditEvent) =>
    Buffer.from(`${event.occurredAt}|${event.id}`, "utf8").toString("base64url");
  const decodeCursor = (cursor: string): { occurredAt: string; id: string } | null => {
    const text = Buffer.from(cursor, "base64url").toString("utf8");
    if (Buffer.from(text, "utf8").toString("base64url") !== cursor) return null;
    const [occurredAt, id, extra] = text.split("|");
    if (occurredAt === undefined || id === undefined || extra !== undefined) return null;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(occurredAt)) return null;
    return { occurredAt, id };
  };
  /** An instant's text as microseconds since the epoch, exactly (no rounding to the millisecond), or null when it is not a real instant. */
  const micros = (text: string): bigint | null => {
    const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(text);
    if (match === null) return null;
    const seconds = Date.parse(`${match[1]}Z`);
    if (Number.isNaN(seconds) || new Date(seconds).toISOString().slice(0, 19) !== match[1])
      return null;
    return BigInt(seconds) * 1000n + BigInt((match[2] ?? "").padEnd(6, "0"));
  };
  const badRequest = () => json(400, errorBody("bad_request"));

  function auditRoute(
    organization: FakeOrganization,
    actor: { userId: string; role: Role },
    search: string,
  ): Response {
    if (!authorize(actor, "audit:read")) return json(403, errorBody("forbidden"));
    const raw: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(search)) {
      // A repeated parameter arrives as a list at the real route, and the schema refuses it.
      if (Object.hasOwn(raw, key)) return badRequest();
      raw[key] = value;
    }
    const parsed = auditEventsQuerySchema.safeParse(raw);
    if (!parsed.success) return badRequest();
    const { limit = 50, cursor, action, actorUserId, occurredFrom, occurredBefore } = parsed.data;
    const from = occurredFrom === undefined ? null : micros(occurredFrom);
    const before = occurredBefore === undefined ? null : micros(occurredBefore);
    if (
      (occurredFrom !== undefined && from === null) ||
      (occurredBefore !== undefined && before === null)
    )
      return badRequest();
    const after = cursor === undefined ? null : decodeCursor(cursor);
    if (cursor !== undefined && after === null) return badRequest();
    const newestFirst = (x: FakeAuditEvent, y: FakeAuditEvent) =>
      x.occurredAt === y.occurredAt
        ? y.id.localeCompare(x.id)
        : y.occurredAt.localeCompare(x.occurredAt);
    const rows = organization.auditEvents
      .filter((event) => action === undefined || event.action === action)
      .filter(
        (event) =>
          actorUserId === undefined ||
          (event.actor.type === "user" && event.actor.userId === actorUserId),
      )
      .filter((event) => from === null || micros(event.occurredAt)! >= from)
      .filter((event) => before === null || micros(event.occurredAt)! < before)
      .filter(
        (event) =>
          after === null ||
          event.occurredAt < after.occurredAt ||
          (event.occurredAt === after.occurredAt && event.id < after.id),
      )
      .sort(newestFirst);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return json(200, {
      events: page,
      nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last) : null,
    });
  }

  return api;
}
