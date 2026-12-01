import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { Role } from "@saas/shared";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { startApiServer, type ApiServer } from "./support/api-server.js";
import { AUDIT } from "./support/audit.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import {
  NOT_FOUND,
  UNAUTHORIZED,
  at,
  auditRowsOf,
  caller,
  countedWith,
  headersOf,
  newPerson,
  type Person,
} from "./support/organization-http.js";
import { newOrganization, openDatabase } from "./support/seed.js";
import { startStatementCounter, type StatementCounter } from "./support/statement-counter.js";
import { seedProject } from "./support/audit-targets.js";

// THE CROSS-TENANT ATTACKS, GENERATED FROM THE ROUTE REGISTRY (authorization foundation stop 3; ADR 0011 "Required tests";
// ADR 0008 rule 5). Nobody writes a case per route here: the routes are read from the running API, every route under
// /organizations/:organizationId is attacked, and so every organization route added later (by the orgs-and-invites step, the
// projects step) is attacked the day it is registered, with no edit of this file.
//
// What makes "every route" true and not "every route the registry listed": the test server keeps a SECOND list, from its own
// `onRoute` hook (apps/api/test/support/session-test-server.ts), and the two must agree on every route under the prefix, so a
// route the registry's table failed to show cannot escape. The attacks, for each route and method:
//   1. no session: the 401, before any membership statement;
//   2. a member of B on A's path: the one 404, the same body and headers as an unknown route, one membership statement and
//      nothing else; a member of A on B's path: the same; a malformed id: the same 404 and no statement at all;
//   3. A's members, every role, on A's path: whatever the answer is, it holds none of B's identifiers (B's organization id and
//      name, its members' ids, addresses and names, its event ids, since orgs-and-invites stop 5 its invitation's id and address,
//      and since projects stop 3 its project's id and name).
//      CONTROL: on B's path, B's owner's answers do hold B's identifiers, so the detector can see B's data where it belongs.
//      Some routes WRITE (stop 5: a member leaving, a rename with a valid body would; the empty body of these calls refuses the rest),
//      so A's memberships are restored before each call: every role attacks every route, and none is skipped because it left.
//   4. ONE hand-written attack (projects stop 3, ADR 0015 "Required tests"): B's project id on A's path, for GET, PATCH and DELETE,
//      by every role of A: the one 404 where the hook admits the role (the handler's lookup is restricted by A first), the hook's
//      403 where it does not; never a 200 or a 204, and B's row and B's log unchanged.

const SLOW = { timeout: 180_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let counter: StatementCounter;
let api: ApiServer;

let orgA: string;
let orgB: string;
let inA: Record<Role, Person>;
let inB: Record<"owner" | "admin", Person>;
let invitationB: { id: string; email: string };
let projectB: { id: string; name: string };
let nameB: string;
const ROLES: readonly Role[] = ["owner", "admin", "member", "viewer"];
const PREFIX = "/organizations/:organizationId";

const call = caller(() => api);
const counted = countedWith(() => counter);

interface Entry {
  method: string;
  url: string;
  policy: unknown;
  inOrganizationGroup: boolean;
}
let registry: Entry[];
let underPrefix: Entry[];

const isUnderPrefix = (url: string) => url === PREFIX || url.startsWith(`${PREFIX}/`);
const keyOf = (entry: { method: string; url: string }) => `${entry.method} ${entry.url}`;

async function contextOf(person: Person, organizationId: string): Promise<VerifiedContext> {
  const context = await verifyMembership(database, person.userId, organizationId);
  if (context === null) throw new Error("the seed person is not a member");
  return context;
}

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 2);
  database = app.database;
  counter = await startStatementCounter(clone.url.runtime);
  api = await startApiServer(clones, clone, { runtimeUrl: counter.url });
  orgA = (await newOrganization(owner)).id;
  const b = await newOrganization(owner);
  orgB = b.id;
  nameB = b.name;
  inA = {
    owner: await newPerson(owner, database, orgA, "owner"),
    admin: await newPerson(owner, database, orgA, "admin"),
    member: await newPerson(owner, database, orgA, "member"),
    viewer: await newPerson(owner, database, orgA, "viewer"),
  };
  inB = {
    owner: await newPerson(owner, database, orgB, "owner"),
    admin: await newPerson(owner, database, orgB, "admin"),
  };
  // Data on both sides, so there is something of B's to leak: events of B about B's admin (a snapshot with their details),
  // and one of A's own.
  await withOrganization(database, await contextOf(inB.owner, orgB), (scope) =>
    scope.audit.record(
      {
        action: "role.changed",
        targetId: inB.admin.userId,
        metadata: { from: "member", to: "admin" },
      },
      AUDIT,
    ),
  );
  const ownerOfA = await contextOf(inA.owner, orgA);
  await withOrganization(database, ownerOfA, async (scope) =>
    scope.audit.record(
      { action: "project.created", targetId: await seedProject(owner, ownerOfA), metadata: {} },
      AUDIT,
    ),
  );
  // An invitation of B (stop 5): its id and its address are identifiers of B that no answer to A may hold.
  const emailB = `invitee-b-${randomUUID()}@example.test`;
  const createdB = await withOrganization(database, await contextOf(inB.owner, orgB), (scope) =>
    scope.invitations.create({ email: emailB, role: "member" }, AUDIT),
  );
  if (!createdB.ok) throw new Error("the seed invitation of B was refused");
  invitationB = { id: createdB.invitation.id, email: emailB };
  // A project of B (projects stop 3): its id and its name, made at run time, are identifiers of B.
  const projectNameB = `project-b-${randomUUID()}`;
  const projectOfB = await withOrganization(database, await contextOf(inB.owner, orgB), (scope) =>
    scope.projects.create({ name: projectNameB }, AUDIT),
  );
  if (!projectOfB.ok) throw new Error("the seed project of B was refused");
  projectB = { id: projectOfB.project.id, name: projectNameB };
  registry = JSON.parse((await call(null, "GET", "/test/routes")).body) as Entry[];
  underPrefix = registry.filter((entry) => isUnderPrefix(entry.url));
}, SLOW.timeout);
afterAll(async () => {
  await api?.stop();
  await counter?.close();
  await app?.close();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);
beforeEach((context) => {
  context.onTestFailed(() => {
    console.error(`--- the API child's log ---\n${api.logs()}`);
  });
});

/** A route's path for one organization: every other path parameter gets a random uuid. */
const pathFor = (url: string, organizationId: string) =>
  url.replace(":organizationId", organizationId).replace(/:[A-Za-z]+/g, () => randomUUID());
const bodyFor = (method: string) => (["GET", "HEAD"].includes(method) ? {} : { body: "{}" });

describe("which routes are attacked: every route under the organization prefix, by two independent lists", () => {
  it(
    "the registry's table and Fastify's own onRoute list agree on every route under the prefix, both ways",
    SLOW,
    async () => {
      const fastify = JSON.parse((await call(null, "GET", "/test/fastify-routes")).body) as {
        method: string;
        url: string;
      }[];
      const fromFastify = fastify
        .filter((entry) => isUnderPrefix(entry.url))
        .map(keyOf)
        .sort();
      expect(underPrefix.map(keyOf).sort()).toEqual(fromFastify);
      // CONTROL: Fastify's list is a real, independent list (it holds routes outside the prefix too, like the registry).
      expect(fastify.map(keyOf)).toContain("GET /auth/me");
    },
  );

  it(
    "every one of them is an organization route inside the group; the real audit route and the test routes are among them",
    SLOW,
    async () => {
      for (const entry of underPrefix) {
        expect(entry.policy, keyOf(entry)).toBe("organization");
        expect(entry.inOrganizationGroup, keyOf(entry)).toBe(true);
      }
      const keys = underPrefix.map(keyOf);
      expect(keys).toContain(`GET ${PREFIX}/audit-events`);
      expect(keys).toContain(`HEAD ${PREFIX}/audit-events`);
      expect(keys).toContain(`POST ${PREFIX}/test/echo`);
      // Stop 5's routes, each attacked like every other.
      for (const route of [
        `GET ${PREFIX}/membership`,
        `GET ${PREFIX}/members`,
        `PATCH ${PREFIX}/members/:userId`,
        `DELETE ${PREFIX}/members/:userId`,
        `DELETE ${PREFIX}/membership`,
        `GET ${PREFIX}/invitations`,
        `POST ${PREFIX}/invitations`,
        `DELETE ${PREFIX}/invitations/:invitationId`,
        `GET ${PREFIX}/settings`,
        `PATCH ${PREFIX}/settings`,
        // Projects stop 3's five routes (and the HEAD of each GET).
        `GET ${PREFIX}/projects`,
        `HEAD ${PREFIX}/projects`,
        `POST ${PREFIX}/projects`,
        `GET ${PREFIX}/projects/:projectId`,
        `HEAD ${PREFIX}/projects/:projectId`,
        `PATCH ${PREFIX}/projects/:projectId`,
        `DELETE ${PREFIX}/projects/:projectId`,
      ]) {
        expect(keys).toContain(route);
      }
      expect(underPrefix.length).toBeGreaterThanOrEqual(35);
    },
  );
});

describe("the attacks, generated for every route under the prefix", () => {
  it("no session: the 401 on every route, before any membership statement", SLOW, async () => {
    for (const entry of underPrefix) {
      const { response, membership } = await counted(() =>
        call(null, entry.method, pathFor(entry.url, orgA), bodyFor(entry.method)),
      );
      expect(response.status, keyOf(entry)).toBe(401);
      if (entry.method !== "HEAD")
        expect(response.comparable(), keyOf(entry)).toEqual(UNAUTHORIZED);
      expect(membership, keyOf(entry)).toBe(0);
    }
  });

  it(
    "a member of B on A's path, a member of A on B's path, and a malformed id: the one 404 of an unknown route on every route, with one, one and zero membership statements and nothing else",
    SLOW,
    async () => {
      for (const entry of underPrefix) {
        const name = keyOf(entry);
        // The reference: a path under the prefix that no route matches (a suffix on a route ending in a parameter would match it).
        const unknown = await call(
          inB.owner,
          entry.method,
          at(orgA, `/no-such-route-${randomUUID()}`),
          bodyFor(entry.method),
        );
        expect(unknown.status, name).toBe(404);
        const cases = [
          [
            "B on A",
            await counted(() =>
              call(inB.owner, entry.method, pathFor(entry.url, orgA), bodyFor(entry.method)),
            ),
            1,
          ],
          [
            "A on B",
            await counted(() =>
              call(inA.owner, entry.method, pathFor(entry.url, orgB), bodyFor(entry.method)),
            ),
            1,
          ],
          [
            "malformed",
            await counted(() =>
              call(
                inA.owner,
                entry.method,
                pathFor(entry.url, "not-a-uuid"),
                bodyFor(entry.method),
              ),
            ),
            0,
          ],
        ] as const;
        for (const [label, { response, membership, other }, statements] of cases) {
          expect(response.status, `${label} ${name}`).toBe(404);
          if (entry.method !== "HEAD") {
            expect(response.comparable(), `${label} ${name}`).toEqual(NOT_FOUND);
          }
          expect(headersOf(response), `${label} ${name}`).toEqual(headersOf(unknown));
          expect(membership, `${label} ${name}`).toBe(statements);
          expect(other, `${label} ${name}`).toEqual([]);
        }
      }
    },
  );

  it(
    "every role of A on A's path: no answer of any route holds one of B's identifiers; CONTROL: B's owner on B's path sees B's",
    SLOW,
    async () => {
      const bEvents = (await auditRowsOf(owner, orgB)).map((row) => row.id);
      expect(bEvents.length).toBeGreaterThan(0);
      const identifiersOfB = [
        orgB,
        nameB,
        ...Object.values(inB).flatMap((person) => [person.userId, person.email, person.name]),
        ...bEvents,
        invitationB.id,
        invitationB.email,
        projectB.id,
        projectB.name,
      ];
      for (const entry of underPrefix) {
        for (const role of ROLES) {
          // Restore the membership a previous call may have removed (DELETE …/membership), with its role.
          await owner.query(
            `INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)
             ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
            [orgA, inA[role].userId, role],
          );
          const response = await call(
            inA[role],
            entry.method,
            pathFor(entry.url, orgA),
            bodyFor(entry.method),
          );
          for (const identifier of identifiersOfB) {
            expect(response.body, `${role} ${keyOf(entry)}`).not.toContain(identifier);
            expect(JSON.stringify(response.headers), `${role} ${keyOf(entry)}`).not.toContain(
              identifier,
            );
          }
        }
      }
      // CONTROL: the detector sees B's data where it belongs. The audit route shows B's events and the admin's snapshot, and a
      // test route shows the context, on B's own path.
      const audit = await call(inB.owner, "GET", at(orgB, "/audit-events"));
      expect(audit.status).toBe(200);
      for (const identifier of [orgB, ...bEvents, inB.admin.email, inB.admin.name]) {
        expect(audit.body).toContain(identifier);
      }
      expect((await call(inB.owner, "GET", at(orgB, "/test/members"))).body).toContain(orgB);
      // Stop 5's routes on B's own path show B's invitation, its members and its name.
      const invitations = await call(inB.owner, "GET", at(orgB, "/invitations"));
      expect(invitations.body).toContain(invitationB.id);
      expect(invitations.body).toContain(invitationB.email);
      expect((await call(inB.owner, "GET", at(orgB, "/members"))).body).toContain(inB.admin.email);
      expect((await call(inB.owner, "GET", at(orgB, "/settings"))).body).toContain(nameB);
      // Projects stop 3: B's project, by id and name, in B's own list and at its own path.
      const projects = await call(inB.owner, "GET", at(orgB, "/projects"));
      expect(projects.body).toContain(projectB.id);
      expect(projects.body).toContain(projectB.name);
      expect((await call(inB.owner, "GET", at(orgB, `/projects/${projectB.id}`))).status).toBe(200);
    },
  );

  it(
    "B's project id on A's path, for GET, PATCH and DELETE, by every role of A: the one 404 where the hook admits the role, its 403 where it does not; B's row and B's log unchanged",
    SLOW,
    async () => {
      const rowOfB = async () =>
        (
          await owner.query(
            "SELECT organization_id, name, created_by_user_id, created_at, updated_at FROM projects WHERE id = $1",
            [projectB.id],
          )
        ).rows;
      const before = await rowOfB();
      expect(before).toHaveLength(1);
      const logB = await auditRowsOf(owner, orgB);
      // Written by hand from ADR 0004's matrix: PATCH admits every role but the viewer (holdsAtSomeScope of project:update:own), DELETE
      // admits the owner and the admin (project:delete), GET every role (project:read).
      const expected: Record<string, Record<Role, number>> = {
        GET: { owner: 404, admin: 404, member: 404, viewer: 404 },
        PATCH: { owner: 404, admin: 404, member: 404, viewer: 403 },
        DELETE: { owner: 404, admin: 404, member: 403, viewer: 403 },
      };
      for (const method of ["GET", "PATCH", "DELETE"] as const) {
        for (const role of ROLES) {
          const response = await call(
            inA[role],
            method,
            at(orgA, `/projects/${projectB.id}`),
            method === "PATCH" ? { body: JSON.stringify({ name: `taken-${randomUUID()}` }) } : {},
          );
          expect(response.status, `${role} ${method}`).toBe(expected[method]![role]);
          if (response.status === 404) {
            expect(response.comparable(), `${role} ${method}`).toEqual(NOT_FOUND);
          }
          expect(response.body, `${role} ${method}`).not.toContain(projectB.name);
        }
      }
      expect(await rowOfB()).toEqual(before);
      expect(await auditRowsOf(owner, orgB)).toEqual(logB);
      // CONTROL: B's owner on B's path reaches the row, and the row check sees a change: the read is 200, and a rename is 200 and
      // changes what `rowOfB` returns (the last test of the file, so nothing after it depends on B's row).
      expect((await call(inB.owner, "GET", at(orgB, `/projects/${projectB.id}`))).status).toBe(200);
      const renamed = await call(inB.owner, "PATCH", at(orgB, `/projects/${projectB.id}`), {
        body: JSON.stringify({ name: `renamed-b-${randomUUID()}` }),
      });
      expect(renamed.status).toBe(200);
      expect(await rowOfB()).not.toEqual(before);
    },
  );
});
