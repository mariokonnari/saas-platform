import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { Role } from "@saas/shared";
import type { Database } from "../../src/index.js";
import { API_ORIGIN, sessionFor, type ApiResponse, type ApiServer } from "./api-server.js";
import { addMember } from "./seed.js";
import type { CountedStatement, StatementCounter } from "./statement-counter.js";

// Test support for the organization routes through the real API (authorization foundation stop 3): a person with a real
// session, a same-origin call as that person, and the statements one call sent, counted on the wire. Every value that a test
// later looks for in a body or a log (an email address, a name) is made from random bytes on each run (CLAUDE.md rule 15).

export interface Person {
  userId: string;
  /** Made at run time; the snapshot of an event they cause holds it. */
  email: string;
  /** Made at run time, like the email. */
  name: string;
  cookie: string;
  token: string;
}

/** A user with run-time sentinels for an email and a name, a membership if a role is given, and a real session. */
export async function newPerson(
  owner: pg.Client,
  database: Database,
  organizationId?: string,
  role?: Role,
): Promise<Person> {
  const email = `p-${randomBytes(8).toString("hex")}@example.test`;
  const name = `n-${randomBytes(8).toString("hex")}`;
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id",
    [email, name],
  );
  const userId = rows[0]!.id;
  if (organizationId !== undefined && role !== undefined) {
    await addMember(owner, organizationId, userId, role);
  }
  const { cookie, token } = await sessionFor(database, userId);
  return { userId, email, name, cookie, token };
}

export const at = (organizationId: string, route: string): string =>
  `/organizations/${organizationId}${route}`;

/** A same-origin browser request as `who` (or with no session), with the CSRF token on a non-safe method. */
export function caller(api: () => ApiServer) {
  return (
    who: Person | null,
    method: string,
    path: string,
    options: { body?: string; headers?: Record<string, string> } = {},
  ): Promise<ApiResponse> => {
    const headers: Record<string, string> = {
      origin: API_ORIGIN,
      "sec-fetch-site": "same-origin",
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(who === null ? {} : { cookie: who.cookie }),
      ...(who !== null && !["GET", "HEAD", "OPTIONS"].includes(method)
        ? { "x-csrf-token": who.token }
        : {}),
      ...options.headers,
    };
    return api().request(
      method,
      path,
      options.body === undefined ? { headers } : { headers, body: options.body },
    );
  };
}

export const isMembership = (s: CountedStatement): boolean => /"memberships"/.test(s.text);
export const isSession = (s: CountedStatement): boolean => /"sessions"/.test(s.text);
export const isAuditRead = (s: CountedStatement): boolean => /audit\.audit_logs/.test(s.text);
export const isTransactionControl = (s: CountedStatement): boolean =>
  /^\s*(begin|commit|rollback)\b/i.test(s.text);

/** The statements of one request: all of them, the membership statements, and those that are neither the session's nor BEGIN/COMMIT. */
export function countedWith(counter: () => StatementCounter) {
  return async (run: () => Promise<ApiResponse>) => {
    const mark = counter().statements().length;
    const response = await run();
    const all = counter().since(mark);
    return {
      response,
      all,
      membership: all.filter(isMembership).length,
      audit: all.filter(isAuditRead).length,
      other: all.filter((s) => !isMembership(s) && !isSession(s) && !isTransactionControl(s)),
    };
  };
}

/** Every response header but `date`, which differs by the second. */
export const headersOf = (response: ApiResponse): Record<string, unknown> => {
  const rest: Record<string, unknown> = { ...response.headers };
  delete rest["date"];
  return rest;
};

export const NOT_FOUND = { error: { code: "not_found", message: "Not found" } };
export const FORBIDDEN = { error: { code: "forbidden", message: "Forbidden" } };
export const BAD_REQUEST = { error: { code: "bad_request", message: "Bad request" } };
export const UNAUTHORIZED = { error: { code: "unauthorized", message: "Authentication required" } };

/** One organization's events as the migration role reads them, oldest first, with the time as the data layer formats it. */
export async function auditRowsOf(
  owner: pg.Client,
  organizationId: string,
): Promise<{ id: string; occurredAt: string; action: string; actorUserId: string | null }[]> {
  const { rows } = await owner.query<{
    id: string;
    occurred_at: string;
    action: string;
    actor_user_id: string | null;
  }>(
    `SELECT id::text AS id,
            to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
            action, actor_user_id::text AS actor_user_id
       FROM audit.audit_logs WHERE organization_id = $1 ORDER BY occurred_at, id`,
    [organizationId],
  );
  return rows.map((row) => ({
    id: row.id,
    occurredAt: row.occurred_at,
    action: row.action,
    actorUserId: row.actor_user_id,
  }));
}
