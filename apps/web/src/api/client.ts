import {
  authMeResponseSchema,
  authOptionsResponseSchema,
  changePasswordResponseSchema,
  checkEmailResponseSchema,
  CSRF_HEADER,
  acceptInvitationResponseSchema,
  auditEventsResponseSchema,
  invitationPreviewResponseSchema,
  invitationResponseSchema,
  invitationsResponseSchema,
  membersResponseSchema,
  membershipResponseSchema,
  myOrganizationsResponseSchema,
  registerByInvitationResponseSchema,
  organizationResponseSchema,
  projectResponseSchema,
  projectsResponseSchema,
  resetPasswordResponseSchema,
  settingsResponseSchema,
  signUpResponseSchema,
  verifyResponseSchema,
  type AuditEventsQuery,
  type AuditEventsResponse,
  type AuthMeResponse,
  type MembershipResponse,
} from "@saas/shared";
import type { z } from "zod";
import { ApiError, apiErrorFrom } from "./errors.js";

// The one module that talks to the API (auth stop 7a; ADR 0013 D3 and D8). Everything the screens send goes through `request` below, so
// the rules hold in one place:
//   - the URL is relative (`/api/...`): the browser only ever talks to its own origin (ADR 0003), so the cookie stays first-party;
//   - `credentials: "same-origin"`: the cookie goes with a same-origin request and never with any other;
//   - JSON only: a body is JSON with its Content-Type, and an answer that is not JSON is an error, never parsed by guessing;
//   - the CSRF token, read from `GET /auth/me` or the login answer, is sent as X-CSRF-Token on every request that is not a GET;
//   - every failure becomes an `ApiError` (errors.ts), the one place where the API's error shape is read.
//
// The CSRF token lives in this object's memory and nowhere else: never in localStorage, sessionStorage, a cookie or the URL (a scan and a
// test hold that). A reload loses it and `GET /auth/me` brings it back. Nothing here writes to the console: a request body can hold a
// password or a token.

export type Me = AuthMeResponse["user"];
export type MyOrganization = z.infer<typeof myOrganizationsResponseSchema>["organizations"][number];
export type Organization = z.infer<typeof organizationResponseSchema>;
export type Membership = MembershipResponse;
export type Settings = z.infer<typeof settingsResponseSchema>;
export type MemberView = z.infer<typeof membersResponseSchema>["members"][number];
export type InvitationView = z.infer<typeof invitationResponseSchema>;
export type InvitationPreview = z.infer<typeof invitationPreviewResponseSchema>;
export type ProjectView = z.infer<typeof projectResponseSchema>;
export type AuditEvent = AuditEventsResponse["events"][number];
/** What the audit screen sends: the query of the route without `limit` (the server's page size, 50, is used). */
export type AuditEventsRequest = Omit<AuditEventsQuery, "limit">;

export interface ApiClient {
  /** `GET /auth/me`: the signed-in user, or `null` when the API answers 401 (logged out). Any other failure throws an `ApiError`. */
  me(): Promise<Me | null>;
  /**
   * `GET /auth/options` (going-public stop 2; ADR 0016 D4, the owner's choice Q2 = A): whether public sign-up is open. FAILS CLOSED: a
   * network error, an error status or an answer of another shape all resolve to `{ signUp: false }`, so the link is shown only when the
   * server really said `true`. It never throws.
   */
  authOptions(): Promise<{ signUp: boolean }>;
  signUp(input: { name: string; email: string }): Promise<void>;
  verify(input: { token: string; password: string }): Promise<void>;
  login(input: { email: string; password: string }): Promise<Me>;
  /** `POST /auth/logout`. A 401 is treated as done: the session is already gone (the owner's decision, note N221). */
  logout(): Promise<void>;
  /** `POST /auth/forgot-password`: the same 202 for every address (ADR 0013), so it resolves the same way for all of them. */
  forgotPassword(input: { email: string }): Promise<void>;
  /** `POST /auth/resend-verification`: the same 202 for every address. */
  resendVerification(input: { email: string }): Promise<void>;
  /** `POST /auth/reset-password`: the new password; the API ends every session of the account and logs nobody in. */
  resetPassword(input: { token: string; password: string }): Promise<void>;
  /**
   * `POST /auth/change-password`. On success the API has rotated THIS session (a new id and a new CSRF token) and ended every other one,
   * so the CSRF token of the answer REPLACES the one held here: the old one belongs to a session that no longer exists.
   */
  changePassword(input: { currentPassword: string; newPassword: string }): Promise<void>;
  /** `POST /auth/logout-all`. A 401 is done, as for logout: the session is already gone (note N221, the stop 5b amendment). */
  logoutAll(): Promise<void>;
  // ---- Organizations (orgs-and-invites stop 6a; the routes of stop 5, ADR 0014 "Flows, routes") -------------------------------------
  // An organization id from the address bar is put into a path ENCODED (`organizationPath`), so whatever is typed there stays one path
  // segment: "../auth" cannot reach another route. The server answers a value that is not a uuid with the one 404 (ADR 0011).
  /** `GET /organizations`: the person's own organizations, with the role held in each (register row 10). */
  myOrganizations(): Promise<MyOrganization[]>;
  /** `POST /organizations`: a new organization, of which the person is the owner (register row 11). */
  createOrganization(input: { name: string }): Promise<Organization>;
  /**
   * `GET /organizations/:id/membership`: the caller's permissions there, the ones the shared `authorize` grants (D10). The app decides
   * what to SHOW from `permissions` only, and never reads the role (the guard of tools/src/policy/authorization-reach.ts).
   */
  membership(organizationId: string): Promise<Membership>;
  /** `GET /organizations/:id/settings` (settings:read). */
  settings(organizationId: string): Promise<Settings>;
  /** `PATCH /organizations/:id/settings` (settings:update): the new name, a 204. */
  renameOrganization(organizationId: string, input: { name: string }): Promise<void>;
  // ---- Members and invitations (orgs-and-invites stop 6b). A role is passed as an id the server sent (`assignableRoles`,
  // `invitableRoles`), never read or chosen by the web. ------------------------------------------------------------------------------
  /** `GET …/members`: each member with its label and the actions the caller may take on it (N380). */
  members(organizationId: string): Promise<MemberView[]>;
  /** `PATCH …/members/:userId` with `{ role }`. */
  changeRole(organizationId: string, userId: string, input: { role: string }): Promise<void>;
  /** `DELETE …/members/:userId`. */
  removeMember(organizationId: string, userId: string): Promise<void>;
  /** `DELETE …/membership`: the caller leaves. */
  leave(organizationId: string): Promise<void>;
  /** `GET …/invitations`. */
  invitations(organizationId: string): Promise<InvitationView[]>;
  /** `POST …/invitations`. */
  createInvitation(
    organizationId: string,
    input: { email: string; role: string },
  ): Promise<InvitationView>;
  /** `DELETE …/invitations/:invitationId`. */
  revokeInvitation(organizationId: string, invitationId: string): Promise<void>;
  /** `POST /invitations/preview` (public): the organization's name and the role's label, or the one 400. */
  fetchInvitationPreview(input: { token: string }): Promise<InvitationPreview>;
  /** `POST /invitations/accept` (session): the organization joined. */
  joinFromInvitation(input: { token: string }): Promise<{ organizationId: string }>;
  /** `POST /invitations/register` (public): an account and the membership; no session (the person logs in next). */
  registerFromInvitation(input: { token: string; name: string; password: string }): Promise<void>;
  // ---- Projects (projects stop 4; the routes of stop 3, ADR 0015). Each project carries what the caller may do with it (`createdByYou`,
  // `canRename`, `canDelete`), computed by the server with the row: the web shows those flags and never decides them. A project id is put
  // into the path ENCODED, like an organization id. ------------------------------------------------------------------------------------
  /** `GET …/projects`: every project of the organization, oldest first (unpaged, ADR 0015 D5). */
  projects(organizationId: string): Promise<ProjectView[]>;
  /** `POST …/projects` with `{ name }`: the new project (201), or 409 project_name_taken. */
  createProject(organizationId: string, input: { name: string }): Promise<ProjectView>;
  /** `GET …/projects/:projectId`: one project, or the one 404. */
  project(organizationId: string, projectId: string): Promise<ProjectView>;
  /** `PATCH …/projects/:projectId` with `{ name }`: the renamed project (200), 403, 404 or 409. */
  renameProject(
    organizationId: string,
    projectId: string,
    input: { name: string },
  ): Promise<ProjectView>;
  /** `DELETE …/projects/:projectId`: a 204, 403 or 404. */
  deleteProject(organizationId: string, projectId: string): Promise<void>;
  // ---- The audit log (projects stop 5; the route of the authorization foundation's stop 3, N309; ADR 0015 D4). ------------------------
  /**
   * `GET …/audit-events`: one page, newest first, and the cursor of the next (null on the last). The cursor is a POSITION only (the data
   * layer's base64url of "time|id"): it does not carry the filters, so the next page is asked with the cursor AND the same filters.
   */
  auditEvents(organizationId: string, query: AuditEventsRequest): Promise<AuditEventsResponse>;
  /** Called after any 401 on a request that needs a session, so the session context can sign the page out. */
  onUnauthorized(listener: () => void): () => void;
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** `/organizations/<id><rest>`, the id encoded as one path segment. */
export const organizationPath = (organizationId: string, rest = ""): string =>
  `/organizations/${encodeURIComponent(organizationId)}${rest}`;

interface Call<T> {
  method: Method;
  path: string;
  body?: unknown;
  /** The schema of a 2xx answer with a body. Leave it out for an answer with no body (204, or one whose body is not needed). */
  schema?: z.ZodType<T>;
}

/** `fetchImpl` is the injected seam (ADR 0008 rule 17): the browser's fetch in production, a fake API in the tests. */
export function createApiClient(fetchImpl: typeof fetch = (...args) => fetch(...args)): ApiClient {
  let csrfToken: string | null = null;
  const unauthorizedListeners = new Set<() => void>();

  async function request<T>({ method, path, body, schema }: Call<T>): Promise<T | undefined> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET" && csrfToken !== null) headers[CSRF_HEADER] = csrfToken;

    let response: Response;
    try {
      response = await fetchImpl(`/api${path}`, {
        method,
        headers,
        credentials: "same-origin",
        cache: "no-store",
        // A redirect would be a page the API never sends; following it would hand the request to a URL nobody chose.
        redirect: "error",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      // The browser's own error says nothing useful and may name the URL; the kind is enough.
      throw new ApiError({ kind: "network" });
    }

    if (!response.ok) {
      const error = await apiErrorFrom(response);
      if (error.kind === "unauthorized") {
        csrfToken = null;
        for (const listener of unauthorizedListeners) listener();
      }
      throw error;
    }
    if (schema === undefined) return undefined;
    if (!isJson(response)) throw new ApiError({ kind: "unexpected", status: response.status });
    let parsed: z.ZodSafeParseResult<T>;
    try {
      parsed = schema.safeParse(await response.json());
    } catch {
      throw new ApiError({ kind: "unexpected", status: response.status });
    }
    if (!parsed.success) throw new ApiError({ kind: "unexpected", status: response.status });
    return parsed.data;
  }

  const remember = (answer: AuthMeResponse): Me => {
    csrfToken = answer.csrfToken;
    return answer.user;
  };

  /** Logout and logout-all: a 204, or the guard's 401 for a session already gone (note N221), both mean "no session"; anything else throws. */
  async function endSession(path: string): Promise<void> {
    try {
      await request({ method: "POST", path });
    } catch (error) {
      if (!(error instanceof ApiError && error.kind === "unauthorized")) throw error;
    }
    csrfToken = null;
  }

  return {
    async me() {
      try {
        const answer = await request({
          method: "GET",
          path: "/auth/me",
          schema: authMeResponseSchema,
        });
        return remember(answer as AuthMeResponse);
      } catch (error) {
        if (error instanceof ApiError && error.kind === "unauthorized") return null;
        throw error;
      }
    },
    async authOptions() {
      try {
        const answer = await request({
          method: "GET",
          path: "/auth/options",
          schema: authOptionsResponseSchema,
        });
        return { signUp: answer?.signUp === true };
      } catch {
        return { signUp: false };
      }
    },
    async signUp(input) {
      await request({
        method: "POST",
        path: "/auth/sign-up",
        body: input,
        schema: signUpResponseSchema,
      });
    },
    async verify(input) {
      await request({
        method: "POST",
        path: "/auth/verify",
        body: input,
        schema: verifyResponseSchema,
      });
    },
    async login(input) {
      const answer = await request({
        method: "POST",
        path: "/auth/login",
        body: input,
        schema: authMeResponseSchema,
      });
      return remember(answer as AuthMeResponse);
    },
    async logout() {
      await endSession("/auth/logout");
    },
    async forgotPassword(input) {
      await request({
        method: "POST",
        path: "/auth/forgot-password",
        body: input,
        schema: checkEmailResponseSchema,
      });
    },
    async resendVerification(input) {
      await request({
        method: "POST",
        path: "/auth/resend-verification",
        body: input,
        schema: checkEmailResponseSchema,
      });
    },
    async resetPassword(input) {
      await request({
        method: "POST",
        path: "/auth/reset-password",
        body: input,
        schema: resetPasswordResponseSchema,
      });
    },
    async changePassword(input) {
      const answer = await request({
        method: "POST",
        path: "/auth/change-password",
        body: input,
        schema: changePasswordResponseSchema,
      });
      // The session was rotated: the old token is dead with the old session, and the next write must carry the new one.
      csrfToken = (answer as { csrfToken: string }).csrfToken;
    },
    async logoutAll() {
      await endSession("/auth/logout-all");
    },
    async myOrganizations() {
      const answer = await request({
        method: "GET",
        path: "/organizations",
        schema: myOrganizationsResponseSchema,
      });
      return (answer as z.infer<typeof myOrganizationsResponseSchema>).organizations;
    },
    async createOrganization(input) {
      const answer = await request({
        method: "POST",
        path: "/organizations",
        body: input,
        schema: organizationResponseSchema,
      });
      return answer as Organization;
    },
    async membership(organizationId) {
      const answer = await request({
        method: "GET",
        path: organizationPath(organizationId, "/membership"),
        schema: membershipResponseSchema,
      });
      return answer as Membership;
    },
    async settings(organizationId) {
      const answer = await request({
        method: "GET",
        path: organizationPath(organizationId, "/settings"),
        schema: settingsResponseSchema,
      });
      return answer as Settings;
    },
    async renameOrganization(organizationId, input) {
      await request({
        method: "PATCH",
        path: organizationPath(organizationId, "/settings"),
        body: input,
      });
    },
    async members(organizationId) {
      const answer = await request({
        method: "GET",
        path: organizationPath(organizationId, "/members"),
        schema: membersResponseSchema,
      });
      return (answer as z.infer<typeof membersResponseSchema>).members;
    },
    async changeRole(organizationId, userId, input) {
      await request({
        method: "PATCH",
        path: organizationPath(organizationId, `/members/${encodeURIComponent(userId)}`),
        body: input,
      });
    },
    async removeMember(organizationId, userId) {
      await request({
        method: "DELETE",
        path: organizationPath(organizationId, `/members/${encodeURIComponent(userId)}`),
      });
    },
    async leave(organizationId) {
      await request({ method: "DELETE", path: organizationPath(organizationId, "/membership") });
    },
    async invitations(organizationId) {
      const answer = await request({
        method: "GET",
        path: organizationPath(organizationId, "/invitations"),
        schema: invitationsResponseSchema,
      });
      return (answer as z.infer<typeof invitationsResponseSchema>).invitations;
    },
    async createInvitation(organizationId, input) {
      const answer = await request({
        method: "POST",
        path: organizationPath(organizationId, "/invitations"),
        body: input,
        schema: invitationResponseSchema,
      });
      return answer as InvitationView;
    },
    async revokeInvitation(organizationId, invitationId) {
      await request({
        method: "DELETE",
        path: organizationPath(organizationId, `/invitations/${encodeURIComponent(invitationId)}`),
      });
    },
    async fetchInvitationPreview(input) {
      const answer = await request({
        method: "POST",
        path: "/invitations/preview",
        body: input,
        schema: invitationPreviewResponseSchema,
      });
      return answer as InvitationPreview;
    },
    async joinFromInvitation(input) {
      const answer = await request({
        method: "POST",
        path: "/invitations/accept",
        body: input,
        schema: acceptInvitationResponseSchema,
      });
      return answer as { organizationId: string };
    },
    async registerFromInvitation(input) {
      await request({
        method: "POST",
        path: "/invitations/register",
        body: input,
        schema: registerByInvitationResponseSchema,
      });
    },
    async projects(organizationId) {
      const answer = await request({
        method: "GET",
        path: organizationPath(organizationId, "/projects"),
        schema: projectsResponseSchema,
      });
      return (answer as z.infer<typeof projectsResponseSchema>).projects;
    },
    async createProject(organizationId, input) {
      const answer = await request({
        method: "POST",
        path: organizationPath(organizationId, "/projects"),
        body: input,
        schema: projectResponseSchema,
      });
      return answer as ProjectView;
    },
    async project(organizationId, projectId) {
      const answer = await request({
        method: "GET",
        path: organizationPath(organizationId, `/projects/${encodeURIComponent(projectId)}`),
        schema: projectResponseSchema,
      });
      return answer as ProjectView;
    },
    async renameProject(organizationId, projectId, input) {
      const answer = await request({
        method: "PATCH",
        path: organizationPath(organizationId, `/projects/${encodeURIComponent(projectId)}`),
        body: input,
        schema: projectResponseSchema,
      });
      return answer as ProjectView;
    },
    async deleteProject(organizationId, projectId) {
      await request({
        method: "DELETE",
        path: organizationPath(organizationId, `/projects/${encodeURIComponent(projectId)}`),
      });
    },
    async auditEvents(organizationId, query) {
      const answer = await request({
        method: "GET",
        path: organizationPath(organizationId, `/audit-events${auditQueryString(query)}`),
        schema: auditEventsResponseSchema,
      });
      return answer as AuditEventsResponse;
    },
    onUnauthorized(listener) {
      unauthorizedListeners.add(listener);
      return () => unauthorizedListeners.delete(listener);
    },
  };
}

/** The keys of the audit query, in the one order the query string is written in (so a request is the same text for the same filters). */
const AUDIT_QUERY_KEYS = [
  "action",
  "actorUserId",
  "occurredFrom",
  "occurredBefore",
  "cursor",
] as const;

/** `?action=…&…` with only the values given, or "" when none is. URLSearchParams encodes each value. */
export function auditQueryString(query: AuditEventsRequest): string {
  const params = new URLSearchParams();
  for (const key of AUDIT_QUERY_KEYS) {
    const value = query[key];
    if (value !== undefined) params.set(key, value);
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

const isJson = (response: Response): boolean =>
  /^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "");
