import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  AUDIT_EVENTS_PAGE_MAX,
  auditEventsResponseSchema,
  type AuditEventsResponse,
  type Role,
} from "@saas/shared";
import {
  verifyMembership,
  withOrganization,
  type AuditListOptions,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { AUDIT_PAGE_MAX, encodeAuditCursor } from "../src/repositories/audit.js";
import { startApiServer, type ApiResponse, type ApiServer } from "./support/api-server.js";
import { AUDIT } from "./support/audit.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { assertOnlyOwnOrganization } from "./support/leak-detect.js";
import {
  BAD_REQUEST,
  FORBIDDEN,
  NOT_FOUND,
  UNAUTHORIZED,
  at,
  auditRowsOf,
  caller,
  countedWith,
  headersOf,
  isAuditRead,
  isTransactionControl,
  newPerson,
  type Person,
} from "./support/organization-http.js";
import { addMember, newOrganization, openDatabase } from "./support/seed.js";
import {
  startStatementCounter,
  type CountedStatement,
  type StatementCounter,
} from "./support/statement-counter.js";
import { seedProject } from "./support/audit-targets.js";

// THE AUDIT LOG READ, THROUGH THE REAL API (authorization foundation stop 3; the owner's decision D1, note N297; the landing row
// "The audit query route"). `GET /organizations/:organizationId/audit-events` behind `audit:read`, in the real organization
// group, with real sessions, on a real database; the child's statements are counted on the wire (support/statement-counter.ts).
// Each property has its negative control. Every email address and name is made at run time (CLAUDE.md rule 15).

const SLOW = { timeout: 120_000 };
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
let inB: { owner: Person; admin: Person };
let nobody: Person;
const ROLES: readonly Role[] = ["owner", "admin", "member", "viewer"];
const READERS: readonly Role[] = ["owner", "admin"];

const call = caller(() => api);
const counted = countedWith(() => counter);
const ROUTE = "/audit-events";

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
  orgB = (await newOrganization(owner)).id;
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
  nobody = await newPerson(owner, database);

  // A's events: five, by its owner and its admin; one is about A's member, so a target snapshot holds that member's details.
  const ownerOfA = await contextOf(inA.owner, orgA);
  for (let n = 0; n < 2; n += 1) {
    await withOrganization(database, ownerOfA, async (scope) =>
      scope.audit.record(
        { action: "project.created", targetId: await seedProject(owner, ownerOfA), metadata: {} },
        AUDIT,
      ),
    );
  }
  await withOrganization(database, ownerOfA, (scope) =>
    scope.audit.record(
      {
        action: "role.changed",
        targetId: inA.member.userId,
        metadata: { from: "viewer", to: "member" },
      },
      AUDIT,
    ),
  );
  const adminOfA = await contextOf(inA.admin, orgA);
  for (let n = 0; n < 2; n += 1) {
    await withOrganization(database, adminOfA, async (scope) =>
      scope.audit.record(
        { action: "project.renamed", targetId: await seedProject(owner, adminOfA), metadata: {} },
        AUDIT,
      ),
    );
  }
  // B's events: three, among them `project.deleted`, an action A never records.
  const ownerOfB = await contextOf(inB.owner, orgB);
  await withOrganization(database, ownerOfB, async (scope) =>
    scope.audit.record(
      { action: "project.deleted", targetId: await seedProject(owner, ownerOfB), metadata: {} },
      AUDIT,
    ),
  );
  await withOrganization(database, ownerOfB, (scope) =>
    scope.audit.record(
      {
        action: "role.changed",
        targetId: inB.admin.userId,
        metadata: { from: "member", to: "admin" },
      },
      AUDIT,
    ),
  );
  const adminOfB = await contextOf(inB.admin, orgB);
  await withOrganization(database, adminOfB, async (scope) =>
    scope.audit.record(
      { action: "project.created", targetId: await seedProject(owner, adminOfB), metadata: {} },
      AUDIT,
    ),
  );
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

/** The query string of a list's options, one parameter per option. */
const queryOf = (options: AuditListOptions): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) params.set(key, String(value));
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
};
const page = (response: ApiResponse): AuditEventsResponse =>
  auditEventsResponseSchema.parse(JSON.parse(response.body));

/** Every page of the route as `who` on `organizationId`'s path, following `nextCursor`. */
async function everyPage(who: Person, organizationId: string, options: AuditListOptions = {}) {
  const events: AuditEventsResponse["events"] = [];
  let cursor = options.cursor;
  for (let guard = 0; guard < 50; guard += 1) {
    const response = await call(
      who,
      "GET",
      at(organizationId, ROUTE + queryOf({ ...options, ...(cursor ? { cursor } : {}) })),
    );
    expect(response.status).toBe(200);
    const body = page(response);
    events.push(...body.events);
    if (body.nextCursor === null) return events;
    cursor = body.nextCursor;
  }
  throw new Error("the listing did not end");
}

const idsOf = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

describe("the route in the group: the 401 first, one 404, the 403 per role (ADR 0011 rule 4, decision D4)", () => {
  it(
    "no session: 401 on a real organization, an unknown one and a malformed id, with no membership and no audit statement; CONTROL: the owner's session gets 200",
    SLOW,
    async () => {
      for (const organizationId of [orgA, randomUUID(), "not-a-uuid"]) {
        const { response, membership, audit } = await counted(() =>
          call(null, "GET", at(organizationId, ROUTE)),
        );
        expect(response.status, organizationId).toBe(401);
        expect(response.comparable()).toEqual(UNAUTHORIZED);
        expect([membership, audit]).toEqual([0, 0]);
      }
      expect((await call(inA.owner, "GET", at(orgA, ROUTE))).status).toBe(200);
    },
  );

  it(
    "one 404 for a member of B on A's path, an unknown organization, a malformed id and a user with no membership, the same as an unknown route, and no audit statement; CONTROL: A's owner gets 200",
    SLOW,
    async () => {
      const cases = {
        memberOfB: await counted(() => call(inB.owner, "GET", at(orgA, ROUTE))),
        unknownOrganization: await counted(() => call(inA.owner, "GET", at(randomUUID(), ROUTE))),
        malformed: await counted(() => call(inA.owner, "GET", at("not-a-uuid", ROUTE))),
        noMembership: await counted(() => call(nobody, "GET", at(orgA, ROUTE))),
        unknownRoute: await counted(() => call(inA.owner, "GET", at(orgA, `${ROUTE}x`))),
      };
      const reference = headersOf(cases.memberOfB.response);
      for (const [name, { response, audit, other }] of Object.entries(cases)) {
        expect(response.status, name).toBe(404);
        expect(response.comparable(), name).toEqual(NOT_FOUND);
        expect(headersOf(response), name).toEqual(reference);
        expect(audit, name).toBe(0);
        expect(other, name).toEqual([]);
      }
      expect(cases.memberOfB.membership).toBe(1);
      expect(cases.unknownOrganization.membership).toBe(1);
      expect(cases.malformed.membership).toBe(0);
      const control = await counted(() => call(inA.owner, "GET", at(orgA, ROUTE)));
      expect(control.response.status).toBe(200);
      expect(control.audit).toBe(1);
    },
  );

  it(
    "member and viewer: 403 with the one fixed body and no audit statement; owner and admin: 200 with a page of exactly the published shape, every event A's",
    SLOW,
    async () => {
      const expected: Record<Role, number> = { owner: 200, admin: 200, member: 403, viewer: 403 };
      for (const role of ROLES) {
        const { response, membership, audit } = await counted(() =>
          call(inA[role], "GET", at(orgA, ROUTE)),
        );
        expect(response.status, role).toBe(expected[role]);
        expect(membership, role).toBe(1);
        if (expected[role] === 403) {
          expect(response.comparable(), role).toEqual(FORBIDDEN);
          expect(response.body, role).not.toMatch(/audit|permission|read/i);
          expect(audit, role).toBe(0);
        } else {
          const body = page(response);
          expect(body.events.length, role).toBe(5);
          assertOnlyOwnOrganization(body.events, orgA);
          expect(audit, role).toBe(1);
        }
      }
    },
  );

  it("HEAD equals GET for each role: the same status and headers, and no body", SLOW, async () => {
    for (const role of ROLES) {
      const get = await call(inA[role], "GET", at(orgA, ROUTE));
      const head = await call(inA[role], "HEAD", at(orgA, ROUTE));
      expect(head.status, role).toBe(get.status);
      expect(headersOf(head), role).toEqual(headersOf(get));
      expect(head.body, role).toBe("");
    }
    // And for a stranger: the HEAD of the 404.
    const get = await call(inB.owner, "GET", at(orgA, ROUTE));
    const head = await call(inB.owner, "HEAD", at(orgA, ROUTE));
    expect([get.status, head.status]).toEqual([404, 404]);
    expect(headersOf(head)).toEqual(headersOf(get));
  });

  it("Cache-Control: no-store on the 200, the 400, the 403 and the 404", SLOW, async () => {
    const answers = [
      await call(inA.owner, "GET", at(orgA, ROUTE)),
      await call(inA.owner, "GET", at(orgA, `${ROUTE}?limit=0`)),
      await call(inA.member, "GET", at(orgA, ROUTE)),
      await call(inB.owner, "GET", at(orgA, ROUTE)),
    ];
    expect(answers.map((a) => a.status)).toEqual([200, 400, 403, 404]);
    for (const answer of answers) expect(answer.headers["cache-control"]).toBe("no-store");
  });

  it("the page bound of the wire contract is the data layer's", () => {
    expect(AUDIT_EVENTS_PAGE_MAX).toBe(AUDIT_PAGE_MAX);
  });
});

describe("the query string is the options of scope.audit.list, one to one", () => {
  it(
    "each parameter does exactly what its option does: the route's answer equals the data layer's for the same options",
    SLOW,
    async () => {
      const rows = await auditRowsOf(owner, orgA);
      const middle = rows[2]!.occurredAt;
      const first = await withOrganization(database, await contextOf(inA.owner, orgA), (scope) =>
        scope.audit.list({ limit: 2 }),
      );
      const optionSets: AuditListOptions[] = [
        {},
        { limit: 2 },
        { limit: 2, cursor: first.nextCursor! },
        { action: "project.renamed" },
        { actorUserId: inA.admin.userId },
        { occurredFrom: middle },
        { occurredBefore: middle },
        {
          limit: 1,
          action: "project.created",
          actorUserId: inA.owner.userId,
          occurredFrom: rows[0]!.occurredAt,
        },
      ];
      for (const options of optionSets) {
        const direct = await withOrganization(database, await contextOf(inA.admin, orgA), (scope) =>
          scope.audit.list(options),
        );
        const response = await call(inA.admin, "GET", at(orgA, ROUTE + queryOf(options)));
        expect(response.status, JSON.stringify(options)).toBe(200);
        expect(JSON.parse(response.body), JSON.stringify(options)).toEqual(
          JSON.parse(JSON.stringify(direct)),
        );
      }
      // CONTROL: the filters do filter (a filter that changed nothing would make the comparison above weak).
      expect(
        page(await call(inA.admin, "GET", at(orgA, `${ROUTE}?action=project.renamed`))).events,
      ).toHaveLength(2);
      expect(
        page(await call(inA.admin, "GET", at(orgA, `${ROUTE}?limit=2`))).nextCursor,
      ).not.toBeNull();
    },
  );

  it(
    "paging with nextCursor visits every event of A exactly once, newest first",
    SLOW,
    async () => {
      const events = await everyPage(inA.owner, orgA, { limit: 2 });
      const rows = await auditRowsOf(owner, orgA);
      expect(idsOf(events)).toEqual(idsOf(rows).reverse());
    },
  );

  it(
    "every refusal is ONE 400 body that names no parameter and no value, whether the schema or the data layer refused it, with no audit statement; CONTROL: a valid query is 200",
    SLOW,
    async () => {
      const sentinel = () => `s${randomBytes(8).toString("hex")}`;
      const s = sentinel();
      const queries = [
        `unknown=${s}`,
        `organizationId=${orgB}`,
        `limit=0`,
        `limit=101`,
        `limit=01`,
        `limit=1.5`,
        `limit=-1`,
        `limit=%205`,
        `limit=1e1`,
        `limit=${s}`,
        `limit=1&limit=2`,
        `action=`,
        `action=${s}`,
        `action=project.created&action=project.renamed`,
        `actorUserId=${s}`,
        `actorUserId=${inA.owner.userId.toUpperCase()}`,
        `occurredFrom=${s}`,
        `occurredBefore=2026-11-19`,
        // Only the data layer can refuse these: the shape is right, the meaning is not.
        `occurredFrom=2026-02-30T00:00:00Z`,
        `occurredBefore=2026-13-01T00:00:00Z`,
        `cursor=${randomBytes(18).toString("base64url")}`,
        `cursor=${Buffer.from(`2026-11-19T00:00:00.000000Z|${s}`).toString("base64url")}`,
        `cursor=${s}!`,
      ];
      for (const query of queries) {
        const { response, audit } = await counted(() =>
          call(inA.owner, "GET", at(orgA, `${ROUTE}?${query}`)),
        );
        expect(response.status, query).toBe(400);
        expect(response.comparable(), query).toEqual(BAD_REQUEST);
        expect(response.body, query).not.toContain(s);
        expect(response.body, query).not.toMatch(
          /limit|cursor|action|actor|occurred|organization/i,
        );
        expect(audit, query).toBe(0);
      }
      expect((await call(inA.owner, "GET", at(orgA, `${ROUTE}?limit=100`))).status).toBe(200);
    },
  );

  it(
    "the query string cannot choose the organization: `organizationId` is refused for A's owner, and a member of B naming B on A's path still gets A's 404",
    SLOW,
    async () => {
      const own = await call(inA.owner, "GET", at(orgA, `${ROUTE}?organizationId=${orgB}`));
      expect(own.status).toBe(400);
      expect(own.comparable()).toEqual(BAD_REQUEST);
      const stranger = await counted(() =>
        call(inB.owner, "GET", at(orgA, `${ROUTE}?organizationId=${orgB}`)),
      );
      expect(stranger.response.status).toBe(404);
      expect(stranger.response.comparable()).toEqual(NOT_FOUND);
      expect(stranger.audit).toBe(0);
      // CONTROL: on B's own path, B's owner reads B's events.
      const theirs = page(await call(inB.owner, "GET", at(orgB, ROUTE)));
      expect(theirs.events.length).toBe(3);
      assertOnlyOwnOrganization(theirs.events, orgB);
    },
  );
});

describe("the read is alone in its own short transaction, and has committed before the answer (note N274)", () => {
  it(
    "on the wire: BEGIN, the one audit statement, COMMIT, on one connection; the membership statement is not inside it",
    SLOW,
    async () => {
      const { response, all } = await counted(() => call(inA.owner, "GET", at(orgA, ROUTE)));
      expect(response.status).toBe(200);
      const reads = all.filter(isAuditRead);
      expect(reads).toHaveLength(1);
      const read = reads[0]!;
      const onItsConnection = all.filter((s) => s.connection === read.connection);
      const index = onItsConnection.indexOf(read);
      expect(onItsConnection[index - 1]?.text.trim().toLowerCase()).toBe("begin");
      expect(onItsConnection[index + 1]?.text.trim().toLowerCase()).toBe("commit");
      // The transaction holds nothing else: the statements between its BEGIN and its COMMIT are exactly the read.
      const between = onItsConnection.slice(index - 1, index + 2);
      expect(between.filter((s) => !isTransactionControl(s))).toEqual([read]);
    },
  );

  const withinMs = <T>(promise: Promise<T>, ms: number, what: string): Promise<T> =>
    Promise.race([
      promise,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms),
      ),
    ]);
  /** The COMMIT that a connection sends right after an audit read: the end of the read's transaction. */
  const commitAfterTheRead = (
    statement: CountedStatement,
    earlier: readonly CountedStatement[],
  ): boolean => {
    const previous = earlier.at(-1);
    return /^\s*commit\b/i.test(statement.text) && previous !== undefined && isAuditRead(previous);
  };

  it(
    "with its COMMIT held on the wire, no answer leaves the API; let through, the answer is the 200",
    SLOW,
    async () => {
      const hold = counter.holdNext(commitAfterTheRead);
      let settled = false;
      const pending = call(inA.owner, "GET", at(orgA, ROUTE)).finally(() => {
        settled = true;
      });
      try {
        await withinMs(hold.reached, 15_000, "the COMMIT after the read did not arrive");
        // The COMMIT is held: an answer now could only come from a handler that answers inside its transaction. A correct
        // handler cannot answer until the COMMIT returns, so this wait can never make a correct handler fail.
        await new Promise<void>((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false);
      } finally {
        hold.release();
      }
      const response = await withinMs(pending, 15_000, "no answer after the release");
      expect(response.status).toBe(200);
      expect(page(response).events).toHaveLength(5);
    },
  );

  it(
    "CONTROL: a test-only route that answers from inside its transaction is seen answering while its COMMIT is held",
    SLOW,
    async () => {
      const hold = counter.holdNext(commitAfterTheRead);
      const pending = call(inA.owner, "GET", at(orgA, "/test/answer-before-commit"));
      try {
        await withinMs(hold.reached, 15_000, "the COMMIT after the read did not arrive");
        const response = await withinMs(pending, 15_000, "the inside-the-transaction answer");
        expect(response.status).toBe(200);
      } finally {
        hold.release();
      }
    },
  );
});

describe("no log line holds a person's email address or name (run-time sentinels, CLAUDE.md rule 15)", () => {
  it(
    "after pages that carry the snapshots, refusals and a 400 with a sentinel in the query, the child's log holds none of them; CONTROL: the bodies did",
    SLOW,
    async () => {
      const people = [inA.owner, inA.admin, inA.member];
      const bodies: string[] = [];
      for (const role of READERS) bodies.push((await call(inA[role], "GET", at(orgA, ROUTE))).body);
      bodies.push((await call(inA.owner, "GET", at(orgA, `${ROUTE}?limit=1`))).body);
      bodies.push((await call(inA.owner, "HEAD", at(orgA, ROUTE))).body);
      const querySentinel = `${randomBytes(8).toString("hex")}@example.test`;
      expect(
        (
          await call(
            inA.owner,
            "GET",
            at(orgA, `${ROUTE}?actorUserId=${encodeURIComponent(querySentinel)}`),
          )
        ).status,
      ).toBe(400);
      expect((await call(inA.member, "GET", at(orgA, ROUTE))).status).toBe(403);
      expect((await call(inB.owner, "GET", at(orgA, ROUTE))).status).toBe(404);
      await api.flushLogs();
      const logs = api.logs();
      // CONTROL: the snapshots were in the answers (the actor owner and admin, the target member), and the log is not empty.
      for (const person of people) {
        expect(bodies.join("\n")).toContain(person.email);
        expect(bodies.join("\n")).toContain(person.name);
      }
      expect(logs).toContain("/organizations/");
      for (const person of [...people, inA.viewer, inB.owner, inB.admin]) {
        expect(logs).not.toContain(person.email);
        expect(logs).not.toContain(person.name);
      }
      expect(logs).not.toContain(querySentinel);
      expect(logs).not.toContain(encodeURIComponent(querySentinel));
    },
  );
});

describe("a VerifiedContext lives for one request: removal and role changes act on the very next request", () => {
  it(
    "an admin reads (200); demoted to member, the same session gets 403; removed, 404; re-added as admin, 200 again",
    SLOW,
    async () => {
      const changing = await newPerson(owner, database, orgA, "admin");
      const path = at(orgA, ROUTE);
      expect((await call(changing, "GET", path)).status).toBe(200);
      await owner.query(
        "UPDATE memberships SET role = 'member' WHERE organization_id = $1 AND user_id = $2",
        [orgA, changing.userId],
      );
      const demoted = await counted(() => call(changing, "GET", path));
      expect(demoted.response.status).toBe(403);
      expect(demoted.membership).toBe(1);
      await owner.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        orgA,
        changing.userId,
      ]);
      const removed = await counted(() => call(changing, "GET", path));
      expect(removed.response.status).toBe(404);
      expect(removed.response.comparable()).toEqual(NOT_FOUND);
      expect(removed.audit).toBe(0);
      await addMember(owner, orgA, changing.userId, "admin");
      expect((await call(changing, "GET", path)).status).toBe(200);
    },
  );
});

describe("the leak attacks of the data layer's suite, repeated through HTTP (organization A reading, B's events to find)", () => {
  const theirs = async () => idsOf(await auditRowsOf(owner, orgB));

  it.each(READERS)(
    "[http.list] as A's %s, every page of A's log holds exactly A's events and none of B's; CONTROL: B has events",
    async (role) => {
      const events = await everyPage(inA[role], orgA, { limit: 2 });
      assertOnlyOwnOrganization(events, orgA);
      expect(idsOf(events).sort()).toEqual(idsOf(await auditRowsOf(owner, orgA)).sort());
      expect((await theirs()).length).toBe(3);
    },
    SLOW.timeout,
  );

  it.each(READERS)(
    "[http.cursor] as A's %s, a cursor made by paging in B returns none of B's events on A's path; CONTROL: on B's path it returns B's next page",
    async (role) => {
      const first = page(await call(inB.owner, "GET", at(orgB, `${ROUTE}?limit=1`)));
      expect(first.nextCursor).not.toBeNull();
      const query = `${ROUTE}?limit=100&cursor=${first.nextCursor!}`;
      const inAPath = page(await call(inA[role], "GET", at(orgA, query)));
      assertOnlyOwnOrganization(inAPath.events, orgA);
      const b = await theirs();
      expect(inAPath.events.filter((e) => b.includes(e.id))).toEqual([]);
      const inBPath = page(await call(inB.owner, "GET", at(orgB, query)));
      expect(inBPath.events.length).toBeGreaterThan(0);
      assertOnlyOwnOrganization(inBPath.events, orgB);
    },
    SLOW.timeout,
  );

  it.each(READERS)(
    "[http.filter] as A's %s, filters naming B's owner, an action only B has, or the instant of B's oldest event return none of B's; CONTROL: on B's path they do",
    async (role) => {
      const oldestOfB = (await auditRowsOf(owner, orgB))[0]!;
      const filters: AuditListOptions[] = [
        { actorUserId: inB.owner.userId },
        { action: "project.deleted" },
        { action: "project.deleted", actorUserId: inB.owner.userId },
        { occurredFrom: oldestOfB.occurredAt },
      ];
      const b = await theirs();
      for (const filter of filters) {
        const inAPath = await everyPage(inA[role], orgA, filter);
        assertOnlyOwnOrganization(inAPath, orgA);
        expect(
          inAPath.filter((e) => b.includes(e.id)),
          JSON.stringify(filter),
        ).toEqual([]);
        if (!("occurredFrom" in filter)) expect(inAPath, JSON.stringify(filter)).toEqual([]);
        const inBPath = await everyPage(inB.owner, orgB, filter);
        expect(inBPath.length, JSON.stringify(filter)).toBeGreaterThan(0);
        assertOnlyOwnOrganization(inBPath, orgB);
      }
    },
    SLOW.timeout,
  );

  it.each(READERS)(
    "[http.guessed-id] as A's %s, B's real event ids made into a cursor by hand, or sent as an actor, return none of B's; CONTROL: the hand-made cursor on B's path returns B's events",
    async (role) => {
      const rows = await auditRowsOf(owner, orgB);
      const newest = rows.at(-1)!;
      const cursor = encodeAuditCursor(newest.occurredAt, newest.id);
      const inAPath = page(
        await call(inA[role], "GET", at(orgA, `${ROUTE}?limit=100&cursor=${cursor}`)),
      );
      assertOnlyOwnOrganization(inAPath.events, orgA);
      expect(inAPath.events.filter((e) => idsOf(rows).includes(e.id))).toEqual([]);
      for (const id of idsOf(rows)) {
        const asActor = page(await call(inA[role], "GET", at(orgA, `${ROUTE}?actorUserId=${id}`)));
        expect(asActor.events).toEqual([]);
      }
      const inBPath = page(
        await call(inB.owner, "GET", at(orgB, `${ROUTE}?limit=100&cursor=${cursor}`)),
      );
      expect(inBPath.events.length).toBeGreaterThan(0);
      assertOnlyOwnOrganization(inBPath.events, orgB);
    },
    SLOW.timeout,
  );

  it(
    "[http.path] B's owner with B's own cursor on A's path gets A's 404, not B's page: the path decides, through the membership",
    SLOW,
    async () => {
      const first = page(await call(inB.owner, "GET", at(orgB, `${ROUTE}?limit=1`)));
      const response = await counted(() =>
        call(inB.owner, "GET", at(orgA, `${ROUTE}?limit=100&cursor=${first.nextCursor!}`)),
      );
      expect(response.response.status).toBe(404);
      expect(response.response.comparable()).toEqual(NOT_FOUND);
      expect(response.audit).toBe(0);
    },
  );
});
