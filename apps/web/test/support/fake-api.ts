import { randomBytes, randomUUID } from "node:crypto";
import { authorize, membershipView, type Role } from "@saas/shared";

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

export interface FakeOrganization {
  id: string;
  name: string;
  createdAt: string;
  /** The account's role here, or null when the account is not (or no longer) a member. */
  role: Role | null;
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
  /** The organizations the fake knows (the account is a member of those with a role). */
  organizations: FakeOrganization[];
  /** Adds an organization of which the account is a member with `role` (null: an organization the account is not in). */
  addOrganization(name: string, role?: Role | null): FakeOrganization;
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
      const organization = { id: randomUUID(), name, createdAt: new Date().toISOString(), role };
      organizations.push(organization);
      return organization;
    },
    csrfToken: randomToken(),
    signedIn: false,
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
      const override = overrides.get(route);
      if (override !== undefined) return override(recorded);
      return answer(route, recorded);
    },
  };

  const me = () => ({
    user: { id: account.id, name: account.name, email: account.email, emailVerifiedAt: null },
    csrfToken: api.csrfToken,
  });
  const sessionOk = (r: Recorded) => api.signedIn && r.headers["x-csrf-token"] === api.csrfToken;
  let resetUsed = false;

  function answer(route: string, r: Recorded): Response {
    const body = (r.body ?? {}) as Record<string, unknown>;
    switch (route) {
      case "GET /auth/me":
        return api.signedIn ? json(200, me()) : json(401, errorBody("unauthorized"));
      case "POST /auth/sign-up":
        return json(202, { status: "check_email" });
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

  const ORGANIZATION_ROUTE = /^(GET|PATCH) \/organizations\/([^/]+)\/(membership|settings)$/;
  const notFound = () => json(404, errorBody("not_found"));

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
    const match = ORGANIZATION_ROUTE.exec(route);
    if (match === null) return notFound();
    const [, method, id, page] = match;
    if (!api.signedIn) return json(401, errorBody("unauthorized"));
    // The path's id arrives encoded, as the client sends it (src/api/client.ts, organizationPath).
    let decoded: string;
    try {
      decoded = decodeURIComponent(id!);
    } catch {
      return notFound();
    }
    const organization = organizations.find((o) => o.id === decoded);
    if (organization === undefined || organization.role === null) return notFound();
    const actor = { userId: account.id, role: organization.role };
    if (page === "membership" && method === "GET") {
      return json(200, membershipView({ organizationId: organization.id, ...actor }));
    }
    if (page === "settings" && method === "GET") {
      if (!authorize(actor, "settings:read")) return json(403, errorBody("forbidden"));
      return json(200, { name: organization.name });
    }
    if (page === "settings" && method === "PATCH") {
      if (!sessionOk(r)) return json(403, errorBody("csrf_rejected"));
      if (!authorize(actor, "settings:update")) return json(403, errorBody("forbidden"));
      const name = typeof body["name"] === "string" ? body["name"].trim() : "";
      if (name === "" || name.length > 200) return json(400, errorBody("bad_request"));
      organization.name = name;
      return new Response(null, { status: 204 });
    }
    return notFound();
  }

  return api;
}
