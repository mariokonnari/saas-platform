import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { Role } from "@saas/shared";
import type { Database } from "../src/index.js";
import { startApiServer, withinOneWindow, type ApiServer } from "./support/api-server.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import {
  BAD_REQUEST,
  FORBIDDEN,
  NOT_FOUND,
  at,
  auditRowsOf,
  caller,
  countedWith,
  newPerson,
  type Person,
} from "./support/organization-http.js";
import { newOrganization, openDatabase } from "./support/seed.js";
import { startStatementCounter, type StatementCounter } from "./support/statement-counter.js";

// The projects routes through the REAL API (the child test server, real sessions, real HTTP): projects step, stop 3; ADR 0015 "The routes",
// "The own-scoped rename" and "Required tests"; the landing row of N308 ("The ownership guard proves a question, not the row"). Each route as
// each role with its negative control; the rename's three questions in their order (the hook's `holdsAtSomeScope`, the row, then
// `authorizeOwnedResource` with that row, then the write); a failure forced right after the check; `409 project_name_taken`; D3's bucket at
// its limit; one event per successful write and none for a refused one; CSRF and no-store on every project route; the three methods of one
// shared path each reaching its own handler (N397 R6). Every name and address is made at run time (rule 15) and looked for in the log.

const SLOW = { timeout: 240_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let counter: StatementCounter;
let api: ApiServer;
const call = caller(() => api);
const counted = countedWith(() => counter);
const ROLES: readonly Role[] = ["owner", "admin", "member", "viewer"];
const everyone: Person[] = [];
const names: string[] = [];

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 2);
  database = app.database;
  counter = await startStatementCounter(clone.url.runtime);
  api = await startApiServer(clones, clone, { runtimeUrl: counter.url });
}, SLOW.timeout);
afterAll(async () => {
  await api?.stop();
  await counter?.close();
  await app?.close();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);
beforeEach(async (context) => {
  // Each test starts with empty counters, so one test's writes never meet another's limit.
  await owner.query("DELETE FROM rate_limits");
  context.onTestFailed(() => console.error(`--- the API child's log ---\n${api.logs()}`));
});

const json = (value: unknown) => ({ body: JSON.stringify(value) });
const parsed = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;
/** A project name made at run time (rule 15), remembered for the log check at the end. */
const aName = (label = "Project") => {
  const value = `${label} ${randomBytes(6).toString("hex")}`;
  names.push(value);
  return value;
};
const TAKEN = {
  error: { code: "project_name_taken", message: "A project with this name already exists" },
};
const INTERNAL = { error: { code: "internal_error", message: "Internal server error" } };

/** A fresh organization with one person of each role, and a second member. */
async function team() {
  const organizationId = (await newOrganization(owner, `Org ${randomBytes(4).toString("hex")}`)).id;
  const people = {} as Record<Role | "member2", Person>;
  for (const role of ROLES) people[role] = await newPerson(owner, database, organizationId, role);
  people.member2 = await newPerson(owner, database, organizationId, "member");
  everyone.push(...Object.values(people));
  return { organizationId, people };
}
type Team = Awaited<ReturnType<typeof team>>;

/** Creates a project through the real route as `who` and returns its id. */
async function created(t: Team, who: Person, name = aName()): Promise<string> {
  const response = await call(who, "POST", at(t.organizationId, "/projects"), json({ name }));
  if (response.status !== 201) throw new Error(`the seed create answered ${response.status}`);
  return parsed(response)["id"] as string;
}

/** The stored row as the migration role reads it, or null; the times as text, so two reads compare exactly. */
async function rowOf(id: string) {
  const { rows } = await owner.query<{
    organization_id: string;
    name: string;
    created_by_user_id: string;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT organization_id::text, name, created_by_user_id::text, created_at::text, updated_at::text
       FROM projects WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}
const projectCount = async (organizationId: string) =>
  Number(
    (
      await owner.query<{ n: string }>(
        "SELECT count(*) AS n FROM projects WHERE organization_id = $1",
        [organizationId],
      )
    ).rows[0]!.n,
  );
/** The events of one organization about one target, as action and actor, oldest first. */
async function eventsAbout(organizationId: string, targetId: string) {
  const { rows } = await owner.query<{ action: string; actor: string | null }>(
    `SELECT action, actor_user_id::text AS actor FROM audit.audit_logs
      WHERE organization_id = $1 AND target_id = $2 ORDER BY occurred_at, id`,
    [organizationId, targetId],
  );
  return rows;
}
const bucketRows = async () =>
  (
    await owner.query<{ count: number }>(
      "SELECT count FROM rate_limits WHERE bucket = 'project-write-user' ORDER BY count",
    )
  ).rows.map((row) => row.count);

/** The audit writer's INSERT, as it goes on the wire (raw SQL in repositories/audit.ts; quoted or not). */
const AUDIT_INSERT = /insert\s+into\s+"?audit"?\."?audit_logs"?/i;
const VIEW_KEYS = [
  "canDelete",
  "canRename",
  "createdAt",
  "createdByYou",
  "id",
  "name",
  "updatedAt",
];

describe("GET …/projects (project:read, every role): every project, each with what THIS caller may do, decided on the server", () => {
  // Written by hand (ADR 0004's matrix; never computed with authorize here): for each viewer role, the flags of a project the OWNER created
  // and of one the MEMBER created, in that order (the list is ordered by created_at, then id).
  const EXPECTED: Record<
    Role,
    { createdByYou: boolean; canRename: boolean; canDelete: boolean }[]
  > = {
    owner: [
      { createdByYou: true, canRename: true, canDelete: true },
      { createdByYou: false, canRename: true, canDelete: true },
    ],
    admin: [
      { createdByYou: false, canRename: true, canDelete: true },
      { createdByYou: false, canRename: true, canDelete: true },
    ],
    member: [
      { createdByYou: false, canRename: false, canDelete: false },
      { createdByYou: true, canRename: true, canDelete: false },
    ],
    viewer: [
      { createdByYou: false, canRename: false, canDelete: false },
      { createdByYou: false, canRename: false, canDelete: false },
    ],
  };

  it.each(ROLES)(
    "as the %s: 200, both projects in creation order with the hand-written flags, and no organization or creator id on the wire",
    SLOW,
    async (role) => {
      const t = await team();
      const byOwner = await created(t, t.people.owner);
      const byMember = await created(t, t.people.member);
      const response = await call(t.people[role], "GET", at(t.organizationId, "/projects"));
      expect(response.status).toBe(200);
      const projects = parsed(response)["projects"] as Record<string, unknown>[];
      expect(projects.map((p) => p["id"])).toEqual([byOwner, byMember]);
      expect(
        projects.map(({ createdByYou, canRename, canDelete }) => ({
          createdByYou,
          canRename,
          canDelete,
        })),
      ).toEqual(EXPECTED[role]);
      for (const project of projects) expect(Object.keys(project).sort()).toEqual(VIEW_KEYS);
      expect(response.body).not.toContain(t.organizationId);
      expect(response.body).not.toContain(t.people.owner.userId);
      expect(response.body).not.toContain(t.people.member.userId);
    },
  );

  it("an organization with no project: 200 and an empty list", SLOW, async () => {
    const t = await team();
    const response = await call(t.people.viewer, "GET", at(t.organizationId, "/projects"));
    expect(response.status).toBe(200);
    expect(parsed(response)).toEqual({ projects: [] });
  });
});

describe("POST …/projects (project:create: owner, admin, member)", () => {
  it.each(["owner", "admin", "member"] as const)(
    "as the %s: 201 with the view; the row's organization and creator come from the context; exactly one project.created event by the caller",
    SLOW,
    async (role) => {
      const t = await team();
      const name = aName();
      const response = await call(
        t.people[role],
        "POST",
        at(t.organizationId, "/projects"),
        json({ name }),
      );
      expect(response.status).toBe(201);
      const body = parsed(response);
      expect(body).toMatchObject({
        name,
        createdByYou: true,
        canRename: true,
        canDelete: role !== "member",
      });
      const id = body["id"] as string;
      const row = await rowOf(id);
      expect(row).toMatchObject({
        organization_id: t.organizationId,
        name,
        created_by_user_id: t.people[role].userId,
      });
      expect(await eventsAbout(t.organizationId, id)).toEqual([
        { action: "project.created", actor: t.people[role].userId },
      ]);
    },
  );

  it(
    "as the viewer: the hook's 403 (one fixed body), no row, no event, and the write bucket not counted",
    SLOW,
    async () => {
      const t = await team();
      const before = await auditRowsOf(owner, t.organizationId);
      const response = await call(
        t.people.viewer,
        "POST",
        at(t.organizationId, "/projects"),
        json({ name: aName() }),
      );
      expect(response.status).toBe(403);
      expect(response.comparable()).toEqual(FORBIDDEN);
      expect(await projectCount(t.organizationId)).toBe(0);
      expect(await auditRowsOf(owner, t.organizationId)).toEqual(before);
      expect(await bucketRows()).toEqual([]);
    },
  );

  it(
    "a bad body is the generic 400 and writes nothing: no name, a blank name, 201 characters, a control character, a creator or an organization in the body",
    SLOW,
    async () => {
      const t = await team();
      for (const body of [
        {},
        { name: "   " },
        { name: "x".repeat(201) },
        { name: "tab\there" },
        { name: aName(), createdByUserId: t.people.member.userId },
        { name: aName(), organizationId: randomUUID() },
      ]) {
        const response = await call(
          t.people.owner,
          "POST",
          at(t.organizationId, "/projects"),
          json(body),
        );
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(response.comparable()).toEqual(BAD_REQUEST);
      }
      expect(await projectCount(t.organizationId)).toBe(0);
      expect(await auditRowsOf(owner, t.organizationId)).toEqual([]);
      // CONTROL: 200 characters, and a name with spaces around it (trimmed), are accepted.
      const long = await call(
        t.people.owner,
        "POST",
        at(t.organizationId, "/projects"),
        json({ name: "y".repeat(200) }),
      );
      expect(long.status).toBe(201);
      const padded = aName();
      const trimmed = await call(
        t.people.owner,
        "POST",
        at(t.organizationId, "/projects"),
        json({ name: `  ${padded}  ` }),
      );
      expect(parsed(trimmed)["name"]).toBe(padded);
    },
  );

  it(
    "a name another project of this organization holds: 409 project_name_taken (the name not echoed), one row, one event; another organization may use it; the comparison is case-sensitive (a stated limit)",
    SLOW,
    async () => {
      const t = await team();
      const name = aName("Alpha");
      const first = await created(t, t.people.owner, name);
      const again = await call(
        t.people.member,
        "POST",
        at(t.organizationId, "/projects"),
        json({ name }),
      );
      expect(again.status).toBe(409);
      expect(again.comparable()).toEqual(TAKEN);
      expect(again.body).not.toContain(name);
      expect(await projectCount(t.organizationId)).toBe(1);
      const events = await auditRowsOf(owner, t.organizationId);
      expect(events.map((e) => e.action)).toEqual(["project.created"]);
      expect(await eventsAbout(t.organizationId, first)).toHaveLength(1);
      // Another organization: the same name is free there.
      const other = await team();
      expect(
        (
          await call(
            other.people.owner,
            "POST",
            at(other.organizationId, "/projects"),
            json({ name }),
          )
        ).status,
      ).toBe(201);
      // Case-sensitive: the lower-case spelling is a different name (ADR 0015 "Known risks and limits").
      expect(
        (
          await call(
            t.people.owner,
            "POST",
            at(t.organizationId, "/projects"),
            json({ name: name.toLowerCase() }),
          )
        ).status,
      ).toBe(201);
    },
  );
});

describe("GET …/projects/:projectId (project:read, every role)", () => {
  it.each(ROLES)(
    "as the %s: 200 with the view; an unknown id and a malformed id are the one 404",
    SLOW,
    async (role) => {
      const t = await team();
      const id = await created(t, t.people.member);
      const response = await call(t.people[role], "GET", at(t.organizationId, `/projects/${id}`));
      expect(response.status).toBe(200);
      const body = parsed(response);
      expect(Object.keys(body).sort()).toEqual(VIEW_KEYS);
      expect(body["id"]).toBe(id);
      expect(body["createdByYou"]).toBe(role === "member");
      for (const path of [`/projects/${randomUUID()}`, "/projects/not-a-uuid"]) {
        const missing = await call(t.people[role], "GET", at(t.organizationId, path));
        expect(missing.status, path).toBe(404);
        expect(missing.comparable()).toEqual(NOT_FOUND);
      }
    },
  );
});

describe("PATCH …/projects/:projectId: the first own-scoped route (project:update:own, ownership resource; the landing row of N308)", () => {
  const rename = (t: Team, who: Person, id: string, name: string) =>
    call(who, "PATCH", at(t.organizationId, `/projects/${id}`), json({ name }));

  it(
    "a member renaming ANOTHER member's project: 403, the one fixed body; the row and the audit log unchanged; the row was read and no UPDATE was sent",
    SLOW,
    async () => {
      const t = await team();
      const id = await created(t, t.people.member2);
      const row = await rowOf(id);
      const log = await auditRowsOf(owner, t.organizationId);
      const { response, other } = await counted(() =>
        rename(t, t.people.member, id, aName("Taken over")),
      );
      expect(response.status).toBe(403);
      expect(response.comparable()).toEqual(FORBIDDEN);
      expect(await rowOf(id)).toEqual(row);
      expect(await auditRowsOf(owner, t.organizationId)).toEqual(log);
      // On the wire: the row was loaded (the handler asked with it), and nothing was written.
      expect(other.some((s) => /^\s*select\b[\s\S]*\bfrom "projects"/i.test(s.text))).toBe(true);
      expect(other.some((s) => /^\s*update "projects"/i.test(s.text))).toBe(false);
      expect(other.some((s) => AUDIT_INSERT.test(s.text))).toBe(false);
    },
  );

  it(
    "CONTROL: the same member renames their OWN project: 200 with the new name and a later updated_at; exactly one project.renamed event by them",
    SLOW,
    async () => {
      const t = await team();
      const id = await created(t, t.people.member);
      const before = await rowOf(id);
      const name = aName("Renamed");
      const response = await rename(t, t.people.member, id, name);
      expect(response.status).toBe(200);
      expect(parsed(response)).toMatchObject({ id, name, createdByYou: true, canRename: true });
      const after = await rowOf(id);
      expect(after?.name).toBe(name);
      expect(after?.created_by_user_id).toBe(t.people.member.userId);
      expect(after!.updated_at > before!.updated_at).toBe(true);
      expect(await eventsAbout(t.organizationId, id)).toEqual([
        { action: "project.created", actor: t.people.member.userId },
        { action: "project.renamed", actor: t.people.member.userId },
      ]);
    },
  );

  it.each(["admin", "owner"] as const)(
    "the %s renames any project (a member's): 200, the row renamed, the creator unchanged, one project.renamed event by them",
    SLOW,
    async (role) => {
      const t = await team();
      const id = await created(t, t.people.member);
      const name = aName("By a manager");
      const response = await rename(t, t.people[role], id, name);
      expect(response.status).toBe(200);
      expect(parsed(response)).toMatchObject({ name, createdByYou: false, canRename: true });
      expect(await rowOf(id)).toMatchObject({ name, created_by_user_id: t.people.member.userId });
      expect((await eventsAbout(t.organizationId, id)).at(-1)).toEqual({
        action: "project.renamed",
        actor: t.people[role].userId,
      });
    },
  );

  it(
    "a viewer: the hook's 403 BEFORE any project is read (only the membership statement), and not counted in the write bucket",
    SLOW,
    async () => {
      const t = await team();
      const id = await created(t, t.people.owner);
      await owner.query("DELETE FROM rate_limits");
      const { response, membership, other } = await counted(() =>
        rename(t, t.people.viewer, id, aName()),
      );
      expect(response.status).toBe(403);
      expect(response.comparable()).toEqual(FORBIDDEN);
      expect(membership).toBe(1);
      expect(other).toEqual([]);
      expect(await bucketRows()).toEqual([]);
    },
  );

  it(
    "a member on an id that does not exist, and on a malformed id: the one 404, not a 403 (no existence oracle: project:read lists every project to them)",
    SLOW,
    async () => {
      const t = await team();
      for (const id of [randomUUID(), "not-a-uuid"]) {
        const response = await rename(t, t.people.member, id, aName());
        expect(response.status, id).toBe(404);
        expect(response.comparable()).toEqual(NOT_FOUND);
      }
    },
  );

  it(
    "a name another project holds: 409 project_name_taken; the row unchanged and no project.renamed event; a bad body is the 400",
    SLOW,
    async () => {
      const t = await team();
      const holder = aName("Holder");
      await created(t, t.people.owner, holder);
      const id = await created(t, t.people.member);
      const row = await rowOf(id);
      const response = await rename(t, t.people.member, id, holder);
      expect(response.status).toBe(409);
      expect(response.comparable()).toEqual(TAKEN);
      expect(await rowOf(id)).toEqual(row);
      expect((await eventsAbout(t.organizationId, id)).map((e) => e.action)).toEqual([
        "project.created",
      ]);
      for (const body of [
        {},
        { name: "" },
        { name: aName(), createdByUserId: t.people.member.userId },
      ]) {
        const bad = await call(
          t.people.member,
          "PATCH",
          at(t.organizationId, `/projects/${id}`),
          json(body),
        );
        expect(bad.status, JSON.stringify(body)).toBe(400);
      }
      expect(await rowOf(id)).toEqual(row);
    },
  );

  describe("a failure forced right AFTER the check (the member renaming their own project, so authorizeOwnedResource said yes)", () => {
    // Each forced failure is a CHECK added to this file's own database for ONE project and removed in `finally`: it cannot touch another
    // test's rows. (a) the UPDATE itself is refused; (b) the UPDATE succeeds and the event that follows it is refused. Both are 500, and in
    // both the transaction ends in ROLLBACK: no write and no event. The control: the same rename without the CHECK is 200.
    it(
      "(a) the rename statement refused: 500, the row unchanged, no event, the transaction rolled back",
      SLOW,
      async () => {
        const t = await team();
        const id = await created(t, t.people.member);
        const row = await rowOf(id);
        const forbidden = aName("Forced");
        await owner.query(
          `ALTER TABLE projects ADD CONSTRAINT forced_rename_failure CHECK (name <> '${forbidden}')`,
        );
        try {
          const { response, all } = await counted(() => rename(t, t.people.member, id, forbidden));
          expect(response.status).toBe(500);
          expect(response.comparable()).toEqual(INTERNAL);
          expect(all.some((s) => /^\s*update "projects"/i.test(s.text))).toBe(true);
          expect(all.some((s) => /^\s*rollback\s*$/i.test(s.text))).toBe(true);
        } finally {
          await owner.query("ALTER TABLE projects DROP CONSTRAINT forced_rename_failure");
        }
        expect(await rowOf(id)).toEqual(row);
        expect((await eventsAbout(t.organizationId, id)).map((e) => e.action)).toEqual([
          "project.created",
        ]);
        // CONTROL: without the CHECK the same rename goes through.
        expect((await rename(t, t.people.member, id, forbidden)).status).toBe(200);
      },
    );

    it(
      "(b) the rename statement succeeded and its event refused: 500, the row unchanged (the UPDATE rolled back with it), no event",
      SLOW,
      async () => {
        const t = await team();
        const id = await created(t, t.people.member);
        const row = await rowOf(id);
        await owner.query(
          `ALTER TABLE audit.audit_logs ADD CONSTRAINT forced_rename_event_failure
             CHECK (action <> 'project.renamed' OR target_id IS DISTINCT FROM '${id}')`,
        );
        try {
          const { response, all } = await counted(() =>
            rename(t, t.people.member, id, aName("Never stored")),
          );
          expect(response.status).toBe(500);
          expect(response.comparable()).toEqual(INTERNAL);
          const texts = all.map((s) => s.text);
          const update = texts.findIndex((text) => /^\s*update "projects"/i.test(text));
          const event = texts.findIndex((text) => AUDIT_INSERT.test(text));
          expect(update).toBeGreaterThanOrEqual(0);
          expect(event).toBeGreaterThan(update);
          expect(texts.slice(event).some((text) => /^\s*rollback\s*$/i.test(text))).toBe(true);
        } finally {
          await owner.query(
            "ALTER TABLE audit.audit_logs DROP CONSTRAINT forced_rename_event_failure",
          );
        }
        expect(await rowOf(id)).toEqual(row);
        expect((await eventsAbout(t.organizationId, id)).map((e) => e.action)).toEqual([
          "project.created",
        ]);
        expect((await rename(t, t.people.member, id, aName())).status).toBe(200);
      },
    );
  });
});

describe("DELETE …/projects/:projectId (project:delete: admin, owner)", () => {
  it.each(["admin", "owner"] as const)(
    "the %s deletes a member's project: 204, the row gone, one project.deleted event by them; again: the one 404",
    SLOW,
    async (role) => {
      const t = await team();
      const id = await created(t, t.people.member);
      const path = at(t.organizationId, `/projects/${id}`);
      const response = await call(t.people[role], "DELETE", path);
      expect(response.status).toBe(204);
      expect(response.body).toBe("");
      expect(await rowOf(id)).toBeNull();
      expect((await eventsAbout(t.organizationId, id)).at(-1)).toEqual({
        action: "project.deleted",
        actor: t.people[role].userId,
      });
      const again = await call(t.people[role], "DELETE", path);
      expect(again.status).toBe(404);
      expect(again.comparable()).toEqual(NOT_FOUND);
      expect(await eventsAbout(t.organizationId, id)).toHaveLength(2);
    },
  );

  it.each(["member", "viewer"] as const)(
    "a %s: the hook's 403, even on a project the member created; the row stays, no event",
    SLOW,
    async (role) => {
      const t = await team();
      const id = await created(t, t.people.member);
      const response = await call(
        t.people[role],
        "DELETE",
        at(t.organizationId, `/projects/${id}`),
      );
      expect(response.status).toBe(403);
      expect(response.comparable()).toEqual(FORBIDDEN);
      expect(await rowOf(id)).not.toBeNull();
      expect(await eventsAbout(t.organizationId, id)).toHaveLength(1);
    },
  );

  it("an unknown id and a malformed id: the one 404, no event", SLOW, async () => {
    const t = await team();
    for (const id of [randomUUID(), "not-a-uuid"]) {
      const response = await call(
        t.people.owner,
        "DELETE",
        at(t.organizationId, `/projects/${id}`),
      );
      expect(response.status, id).toBe(404);
      expect(response.comparable()).toEqual(NOT_FOUND);
    }
    expect(await auditRowsOf(owner, t.organizationId)).toEqual([]);
  });
});

describe("one path, three methods (the row of N316's mapping, N397 R6): GET, PATCH and DELETE on …/projects/:projectId each reach their own handler", () => {
  it(
    "on ONE project id: GET answers the view, HEAD the same status with no body, PATCH renames, GET sees the new name, DELETE removes, GET is then the 404",
    SLOW,
    async () => {
      const t = await team();
      const id = await created(t, t.people.owner);
      const path = at(t.organizationId, `/projects/${id}`);
      const read = await call(t.people.owner, "GET", path);
      expect(read.status).toBe(200);
      const head = await call(t.people.owner, "HEAD", path);
      expect(head.status).toBe(200);
      expect(head.body).toBe("");
      const name = aName("Shared path");
      expect((await call(t.people.owner, "PATCH", path, json({ name }))).status).toBe(200);
      expect(parsed(await call(t.people.owner, "GET", path))["name"]).toBe(name);
      expect((await call(t.people.owner, "DELETE", path)).status).toBe(204);
      expect((await call(t.people.owner, "GET", path)).status).toBe(404);
      expect((await eventsAbout(t.organizationId, id)).map((e) => e.action)).toEqual([
        "project.created",
        "project.renamed",
        "project.deleted",
      ]);
    },
  );
});

describe("D3: project-write-user, 120 an hour per user, shared by create, rename and delete", () => {
  it(
    "40 creates, 40 renames and 40 deletes by one admin pass; the 121st write is 429 with Retry-After and writes nothing; another user of the same organization is not limited; reads are never counted",
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        const t = await team();
        const admin = t.people.admin;
        const ids: string[] = [];
        for (let i = 0; i < 40; i += 1) ids.push(await created(t, admin));
        for (const id of ids) {
          expect(
            (
              await call(
                admin,
                "PATCH",
                at(t.organizationId, `/projects/${id}`),
                json({ name: aName() }),
              )
            ).status,
          ).toBe(200);
        }
        for (const id of ids) {
          expect(
            (await call(admin, "DELETE", at(t.organizationId, `/projects/${id}`))).status,
          ).toBe(204);
        }
        // Reads do not count: still at 120.
        expect((await call(admin, "GET", at(t.organizationId, "/projects"))).status).toBe(200);
        expect(await bucketRows()).toEqual([120]);
        const events = (await auditRowsOf(owner, t.organizationId)).length;
        const over = await call(
          admin,
          "POST",
          at(t.organizationId, "/projects"),
          json({ name: aName() }),
        );
        expect(over.status).toBe(429);
        expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
        expect(await projectCount(t.organizationId)).toBe(0);
        expect((await auditRowsOf(owner, t.organizationId)).length).toBe(events);
        // A rename and a delete are refused the same way.
        expect(
          (
            await call(
              admin,
              "PATCH",
              at(t.organizationId, `/projects/${randomUUID()}`),
              json({ name: aName() }),
            )
          ).status,
        ).toBe(429);
        expect(
          (await call(admin, "DELETE", at(t.organizationId, `/projects/${randomUUID()}`))).status,
        ).toBe(429);
        // Another user: their own counter.
        expect(
          (
            await call(
              t.people.owner,
              "POST",
              at(t.organizationId, "/projects"),
              json({ name: aName() }),
            )
          ).status,
        ).toBe(201);
        expect(await bucketRows()).toEqual([1, 123]);
      });
    },
  );

  it(
    "only an admitted caller is counted: a stranger's 404 and a viewer's 403 add nothing; a refused body (400) and a missing project (404) do count",
    SLOW,
    async () => {
      const t = await team();
      const stranger = await newPerson(owner, database);
      everyone.push(stranger);
      expect(
        (await call(stranger, "POST", at(t.organizationId, "/projects"), json({ name: aName() })))
          .status,
      ).toBe(404);
      expect(
        (
          await call(
            t.people.viewer,
            "POST",
            at(t.organizationId, "/projects"),
            json({ name: aName() }),
          )
        ).status,
      ).toBe(403);
      expect(await bucketRows()).toEqual([]);
      expect(
        (await call(t.people.member, "POST", at(t.organizationId, "/projects"), json({}))).status,
      ).toBe(400);
      expect(
        (
          await call(
            t.people.member,
            "PATCH",
            at(t.organizationId, `/projects/${randomUUID()}`),
            json({ name: aName() }),
          )
        ).status,
      ).toBe(404);
      expect(await bucketRows()).toEqual([2]);
    },
  );
});

describe("CSRF and no-store on every project route", () => {
  it(
    "each write without the X-CSRF-Token, or without the origin headers: 403 csrf_rejected, nothing written, no event, not counted",
    SLOW,
    async () => {
      const t = await team();
      const id = await created(t, t.people.owner);
      const row = await rowOf(id);
      const log = await auditRowsOf(owner, t.organizationId);
      await owner.query("DELETE FROM rate_limits");
      const writes: [string, string, { body?: string }][] = [
        ["POST", "/projects", json({ name: aName() })],
        ["PATCH", `/projects/${id}`, json({ name: aName() })],
        ["DELETE", `/projects/${id}`, {}],
      ];
      for (const [method, path, options] of writes) {
        for (const headers of [{ "x-csrf-token": "" }, { origin: "", "sec-fetch-site": "" }]) {
          const response = await call(t.people.owner, method, at(t.organizationId, path), {
            ...options,
            headers,
          });
          expect(response.status, `${method} ${path} ${JSON.stringify(headers)}`).toBe(403);
          expect(response.comparable()).toEqual({
            error: { code: "csrf_rejected", message: "Request rejected" },
          });
        }
      }
      expect(await rowOf(id)).toEqual(row);
      expect(await projectCount(t.organizationId)).toBe(1);
      expect(await auditRowsOf(owner, t.organizationId)).toEqual(log);
      expect(await bucketRows()).toEqual([]);
    },
  );

  it(
    "every project route answers Cache-Control: no-store and nosniff, on a success and on a refusal",
    SLOW,
    async () => {
      const t = await team();
      const id = await created(t, t.people.owner);
      const cases: [Person, string, string, { body?: string }][] = [
        [t.people.viewer, "GET", "/projects", {}],
        [t.people.viewer, "HEAD", "/projects", {}],
        [t.people.viewer, "GET", `/projects/${id}`, {}],
        [t.people.viewer, "HEAD", `/projects/${id}`, {}],
        [t.people.viewer, "GET", `/projects/${randomUUID()}`, {}],
        [t.people.member, "POST", "/projects", json({ name: aName() })],
        [t.people.viewer, "POST", "/projects", json({ name: aName() })],
        [t.people.owner, "PATCH", `/projects/${id}`, json({ name: aName() })],
        [t.people.member, "PATCH", `/projects/${id}`, json({ name: aName() })],
        [t.people.member, "DELETE", `/projects/${id}`, {}],
        [t.people.owner, "DELETE", `/projects/${id}`, {}],
      ];
      const statuses: number[] = [];
      for (const [who, method, path, options] of cases) {
        const response = await call(who, method, at(t.organizationId, path), options);
        statuses.push(response.status);
        expect(response.headers["cache-control"], `${method} ${path}`).toBe("no-store");
        expect(response.headers["x-content-type-options"], `${method} ${path}`).toBe("nosniff");
      }
      // CONTROL: the cases are successes and refusals both.
      expect(statuses).toEqual([200, 200, 200, 200, 404, 201, 403, 200, 403, 403, 204]);
    },
  );
});

describe("nothing personal in any log line (run-time sentinels)", () => {
  it(
    "no project name, and no address or name of any person this file created, appears in the API's log",
    SLOW,
    async () => {
      await api.flushLogs();
      const logs = api.logs();
      expect(names.length).toBeGreaterThan(50);
      expect(everyone.length).toBeGreaterThan(20);
      for (const name of names) expect(logs).not.toContain(name);
      for (const person of everyone) {
        expect(logs).not.toContain(person.email);
        expect(logs).not.toContain(person.name);
      }
    },
  );
});
