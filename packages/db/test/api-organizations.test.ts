import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { Role } from "@saas/shared";
import type { Database } from "../src/index.js";
import {
  API_ORIGIN,
  sessionFor,
  startApiServer,
  type ApiResponse,
  type ApiServer,
} from "./support/api-server.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";
import { startStatementCounter, type StatementCounter } from "./support/statement-counter.js";

// The organization group through the REAL API on a real database, as four roles and a stranger (authorization foundation stop
// 2; ADR 0011 rules 2 to 4 and "Required tests"; decisions D2, D4 and D5 of note N297; the plan's section 7). The routes are
// test-only, registered INSIDE the real group through the seam `organizationPlugins` (apps/api/test/support/
// session-test-server.ts), so the real hook, the real `verifyMembership`, the real matrix and the real ownership guard run.
// The child's statements are counted ON THE WIRE by a proxy in front of the clone (support/statement-counter.ts): "exactly
// one membership statement, and no existence query" is a number here. Stop 3 runs the same properties on the real audit route.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let counter: StatementCounter;
let api: ApiServer;

interface Person {
  userId: string;
  cookie: string;
  token: string;
}
let orgA: string;
let orgB: string;
let inA: Record<Role, Person>;
let ownerOfB: Person;
let nobody: Person; // a user with a session and no membership anywhere

const ROLES: readonly Role[] = ["owner", "admin", "member", "viewer"];

async function person(organizationId?: string, role?: Role): Promise<Person> {
  const user = await newUser(owner);
  if (organizationId !== undefined && role !== undefined) {
    await addMember(owner, organizationId, user.id, role);
  }
  const { cookie, token } = await sessionFor(database, user.id);
  return { userId: user.id, cookie, token };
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
    owner: await person(orgA, "owner"),
    admin: await person(orgA, "admin"),
    member: await person(orgA, "member"),
    viewer: await person(orgA, "viewer"),
  };
  ownerOfB = await person(orgB, "owner");
  nobody = await person();
}, SLOW.timeout);
afterAll(async () => {
  await api?.stop();
  await counter?.close();
  await app?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);
beforeEach((context) => {
  context.onTestFailed(() => {
    console.error(`--- the API child's log ---\n${api.logs()}`);
  });
});

/** A same-origin browser request as `who` (or with no session), with the CSRF token on a non-safe method. */
function call(
  who: Person | null,
  method: string,
  path: string,
  options: { body?: string; headers?: Record<string, string> } = {},
): Promise<ApiResponse> {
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
  return api.request(
    method,
    path,
    options.body === undefined ? { headers } : { headers, body: options.body },
  );
}

const at = (organizationId: string, route: string) => `/organizations/${organizationId}${route}`;

/** The statements of one request: those that are not the session's and not a transaction's own BEGIN or COMMIT. */
async function counted(run: () => Promise<ApiResponse>) {
  const mark = counter.statements().length;
  const response = await run();
  const all = counter.since(mark);
  const membership = all.filter((s) => /"memberships"/.test(s.text));
  const other = all.filter(
    (s) =>
      !/"memberships"/.test(s.text) &&
      !/"sessions"/.test(s.text) &&
      !/^\s*(begin|commit|rollback)\b/i.test(s.text),
  );
  return { response, all, membership: membership.length, other };
}

/** Every response header but `date`, which differs by the second. */
const headersOf = (response: ApiResponse) => {
  const rest = { ...response.headers };
  delete rest.date;
  return rest;
};

const NOT_FOUND = { error: { code: "not_found", message: "Not found" } };
const FORBIDDEN = { error: { code: "forbidden", message: "Forbidden" } };

describe("the statement counter itself (the control every count below depends on)", () => {
  it("sees the membership statement of a member's request, and the session's", SLOW, async () => {
    const { response, all, membership } = await counted(() =>
      call(inA.member, "GET", at(orgA, "/test/members")),
    );
    expect(response.status).toBe(200);
    expect(membership).toBe(1);
    expect(all.some((s) => /"sessions"/.test(s.text))).toBe(true);
    // It records SQL text only: no value of the request (the organization id travels as a parameter, never in the text).
    expect(all.some((s) => s.text.includes(orgA))).toBe(false);
  });
});

describe("ADR 0011 rule 4: one 404 for an unknown organization, a non-member and a malformed id", () => {
  it(
    "the same status, body and headers for all three and for an unknown route, with exactly one membership statement for the first two and none for the malformed id",
    SLOW,
    async () => {
      const nonMember = await counted(() => call(ownerOfB, "GET", at(orgA, "/test/members")));
      const unknownOrg = await counted(() =>
        call(ownerOfB, "GET", at(randomUUID(), "/test/members")),
      );
      const malformed = await counted(() =>
        call(ownerOfB, "GET", at("not-a-uuid", "/test/members")),
      );
      const noRoute = await counted(() => call(ownerOfB, "GET", at(orgA, "/test/no-such-route")));

      for (const [name, { response }] of Object.entries({
        nonMember,
        unknownOrg,
        malformed,
        noRoute,
      })) {
        expect(response.status, name).toBe(404);
        expect(response.comparable(), name).toEqual(NOT_FOUND);
      }
      expect(headersOf(unknownOrg.response)).toEqual(headersOf(nonMember.response));
      expect(headersOf(malformed.response)).toEqual(headersOf(nonMember.response));
      expect(headersOf(noRoute.response)).toEqual(headersOf(nonMember.response));
      expect(nonMember.response.headers["cache-control"]).toBe("no-store");

      // The same work for the two that ask: ONE membership statement and nothing else (no existence query).
      expect([nonMember.membership, unknownOrg.membership]).toEqual([1, 1]);
      expect(nonMember.other).toEqual([]);
      expect(unknownOrg.other).toEqual([]);
      // A malformed id cannot name an organization: no membership statement at all.
      expect(malformed.membership).toBe(0);
      expect(malformed.other).toEqual([]);
    },
  );

  it("a user with a session and no membership anywhere gets the same 404", SLOW, async () => {
    const response = await call(nobody, "GET", at(orgA, "/test/members"));
    expect(response.status).toBe(404);
    expect(response.comparable()).toEqual(NOT_FOUND);
  });

  it(
    "the 404 of a stranger is the same for GET, HEAD and POST, and for every organization route of the registry (generated from it)",
    SLOW,
    async () => {
      const table = JSON.parse((await call(null, "GET", "/test/routes")).body) as {
        method: string;
        url: string;
        policy: string;
      }[];
      const routes = table.filter((entry) => entry.policy === "organization");
      expect(routes.length).toBeGreaterThanOrEqual(8);
      for (const route of routes) {
        const path = route.url
          .replace(":organizationId", orgA)
          .replace(/:[A-Za-z]+/g, () => randomUUID());
        const response = await call(
          ownerOfB,
          route.method,
          path,
          route.method === "POST" ? { body: "{}" } : {},
        );
        expect(response.status, `${route.method} ${route.url}`).toBe(404);
        if (route.method !== "HEAD") expect(response.comparable()).toEqual(NOT_FOUND);
      }
    },
  );
});

describe("ADR 0011 rule 4: the session first, so an unauthenticated request gets the 401 and asks no membership", () => {
  it.each([
    ["no cookie", null],
    [
      "a cookie for no session",
      {
        userId: randomUUID(),
        cookie: `__Host-sid=${randomBytes(32).toString("base64url")}`,
        token: "",
      },
    ],
  ] as const)(
    "%s: 401, never 404, and no membership statement, on a real organization and an unknown one",
    SLOW,
    async (_name, who) => {
      for (const organizationId of [orgA, randomUUID(), "not-a-uuid"]) {
        const { response, membership } = await counted(() =>
          call(who, "GET", at(organizationId, "/test/members")),
        );
        expect(response.status).toBe(401);
        expect(membership).toBe(0);
      }
    },
  );
});

describe("ADR 0004 and decision D4: a member without the permission gets 403, one fixed body that never names the permission", () => {
  it(
    "audit:read, for each role, on GET and on its automatic HEAD: the HEAD is refused exactly when its GET is",
    SLOW,
    async () => {
      const expected: Record<Role, number> = { owner: 200, admin: 200, member: 403, viewer: 403 };
      for (const role of ROLES) {
        const get = await call(inA[role], "GET", at(orgA, "/test/audit"));
        const head = await call(inA[role], "HEAD", at(orgA, "/test/audit"));
        expect(get.status, role).toBe(expected[role]);
        expect(head.status, `HEAD ${role}`).toBe(get.status);
        if (get.status === 403) {
          expect(get.comparable()).toEqual(FORBIDDEN);
          expect(get.body).not.toMatch(/audit|permission|read/i);
          expect(get.headers["cache-control"]).toBe("no-store");
        }
      }
    },
  );

  it(
    "the 403 body is the same for every refused role and every refused route, and comes after exactly one membership statement",
    SLOW,
    async () => {
      const bodies = [
        await counted(() => call(inA.member, "GET", at(orgA, "/test/audit"))),
        await counted(() => call(inA.viewer, "GET", at(orgA, "/test/audit"))),
        await counted(() => call(inA.viewer, "POST", at(orgA, "/test/echo"), { body: "{}" })),
      ];
      for (const { response, membership, other } of bodies) {
        expect(response.status).toBe(403);
        expect(response.comparable()).toEqual(FORBIDDEN);
        expect(membership).toBe(1);
        expect(other).toEqual([]);
      }
    },
  );

  it(
    "a member's malformed JSON to a route they may not use is still the 403, not a 400: the permission is checked before the body",
    SLOW,
    async () => {
      const refused = await call(inA.viewer, "POST", at(orgA, "/test/echo"), { body: "{not json" });
      expect(refused.status).toBe(403);
      expect(refused.comparable()).toEqual(FORBIDDEN);
      // Control: the member who MAY use it gets the parser's 400 for the same body.
      const allowed = await call(inA.member, "POST", at(orgA, "/test/echo"), { body: "{not json" });
      expect(allowed.status).toBe(400);
    },
  );

  it(
    "control: every role with the permission reaches the handler, with a context built from the membership row",
    SLOW,
    async () => {
      for (const role of ROLES) {
        const response = await call(inA[role], "GET", at(orgA, "/test/members"));
        expect(response.status, role).toBe(200);
        expect(JSON.parse(response.body)).toEqual({
          organization: { organizationId: orgA, userId: inA[role].userId, role },
          frozen: true,
        });
      }
    },
  );

  it(
    "the context carries the database's id, not the path's: an upper-case id in the path comes back in the row's form",
    SLOW,
    async () => {
      const response = await call(inA.admin, "GET", at(orgA.toUpperCase(), "/test/members"));
      expect(response.status).toBe(200);
      expect(
        (JSON.parse(response.body) as { organization: { organizationId: string } }).organization
          .organizationId,
      ).toBe(orgA);
    },
  );
});

describe("the stage (decision D2): nothing about the body is looked at before the membership and the permission", () => {
  it("a stranger sending malformed JSON gets the 404, not the parser's 400", SLOW, async () => {
    for (const body of ["{not json", "[1,", '{"a":'] as const) {
      const response = await call(ownerOfB, "POST", at(orgA, "/test/echo"), { body });
      expect(response.status).toBe(404);
      expect(response.comparable()).toEqual(NOT_FOUND);
    }
  });

  it(
    "a member with a wrong CSRF token is refused by the root guard (layer 2 covers organization routes), before the membership",
    SLOW,
    async () => {
      // Generated on every run (CLAUDE.md rule 15): a token that is not the session's.
      const wrongToken = randomBytes(32).toString("base64url");
      const { response, membership } = await counted(() =>
        call(inA.member, "POST", at(orgA, "/test/echo"), {
          body: "{}",
          headers: { "x-csrf-token": wrongToken },
        }),
      );
      expect(response.status).toBe(403);
      expect(response.comparable()).toEqual({
        error: { code: "csrf_rejected", message: "Request rejected" },
      });
      expect(membership).toBe(0);
    },
  );

  /**
   * Writes a request on a raw socket. `late`: the head now and the body 50 ms after it. `together`: the head and the body in ONE
   * write, so the body is already buffered in the request stream when the hook runs (the case a hook that pulls from the stream
   * without waiting would empty). No `body`: the head alone, and the body is never sent.
   */
  function raw(
    who: Person,
    path: string,
    length: number,
    body?: string,
    when: "late" | "together" = "late",
  ): Promise<{ status: number; body: string; sentBody: boolean }> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(api.port, "127.0.0.1");
      let received = "";
      let sentBody = false;
      const timer = setTimeout(() => {
        socket.destroy();
        reject(
          new Error(
            "no answer within 15 s while the body was held back: something waited for the body",
          ),
        );
      }, 15_000);
      socket.on("data", (chunk: Buffer) => {
        received += chunk.toString();
      });
      socket.on("close", () => {
        clearTimeout(timer);
        const [head = "", ...rest] = received.split("\r\n\r\n");
        const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);
        resolve({ status, body: rest.join("\r\n\r\n"), sentBody });
      });
      socket.on("error", reject);
      const head = [
        `POST ${path} HTTP/1.1`,
        "Host: 127.0.0.1",
        `Origin: ${API_ORIGIN}`,
        "Sec-Fetch-Site: same-origin",
        "Content-Type: application/json",
        `Content-Length: ${length}`,
        `Cookie: ${who.cookie}`,
        `X-CSRF-Token: ${who.token}`,
        "Connection: close",
        "",
        "",
      ].join("\r\n");
      if (body !== undefined && when === "together") {
        sentBody = true;
        socket.write(head + body);
        return;
      }
      socket.write(head);
      if (body !== undefined) {
        setTimeout(() => {
          sentBody = true;
          socket.write(body);
        }, 50);
      }
    });
  }

  it(
    "the hook never reads the body stream: a stranger whose body is held back still gets the 404 at once",
    SLOW,
    async () => {
      // The head announces 64 bytes and none are ever sent. An answer can only come from a hook that did not wait for them.
      const answer = await raw(ownerOfB, at(orgA, "/test/echo"), 64);
      expect(answer.sentBody).toBe(false);
      expect(answer.status).toBe(404);
      expect(JSON.parse(answer.body)).toMatchObject(NOT_FOUND);
      // The same for a member who lacks the permission: the 403 comes before any body byte.
      const forbidden = await raw(inA.viewer, at(orgA, "/test/echo"), 64);
      expect(forbidden.status).toBe(403);
    },
  );

  it(
    "and it hands the stream on untouched: a member's body reaches the handler whole, sent after the head",
    SLOW,
    async () => {
      const body = JSON.stringify({
        marker: randomBytes(16).toString("hex"),
        nested: { list: [1, 2, 3] },
      });
      const answer = await raw(inA.member, at(orgA, "/test/echo"), Buffer.byteLength(body), body);
      expect(answer.sentBody).toBe(true);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toEqual({ body: JSON.parse(body) });
    },
  );

  it(
    "and a body that arrived WITH the head, already buffered when the hook runs, also reaches the handler whole",
    SLOW,
    async () => {
      const body = JSON.stringify({ marker: randomBytes(16).toString("hex"), list: [4, 5, 6] });
      const answer = await raw(
        inA.member,
        at(orgA, "/test/echo"),
        Buffer.byteLength(body),
        body,
        "together",
      );
      expect(answer.sentBody).toBe(true);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toEqual({ body: JSON.parse(body) });
    },
  );

  it(
    "the stream the hook hands on is untouched: never flowing, never read, no listener (and the probe sees a touch: control)",
    SLOW,
    async () => {
      // Deterministic, not timing-based (the owner's decision at the approval of stop 2, note N308): a hook that resumes,
      // pipes, reads or listens to the stream leaves a mark here, whether or not a byte is lost.
      const body = JSON.stringify({ marker: randomBytes(16).toString("hex") });
      const untouched = await call(inA.member, "POST", at(orgA, "/test/stream-probe"), { body });
      expect(untouched.status).toBe(200);
      expect(JSON.parse(untouched.body)).toEqual({
        stream: { flowing: null, didRead: false, dataListeners: 0, readableListeners: 0 },
        body: JSON.parse(body),
      });
      // Control: a hook before the probe that only calls resume() is seen.
      const touched = await call(inA.member, "POST", at(orgA, "/test/stream-probe-touched"), {
        body,
      });
      expect(touched.status).toBe(200);
      expect((JSON.parse(touched.body) as { stream: { flowing: unknown } }).stream.flowing).toBe(
        true,
      );
    },
  );
});

describe("decision D5: an own-scoped route admits the roles that may hold the permission, and the handler decides with the resource", () => {
  it(
    "project:update:own: the member on their own resource yes, on someone else's no; the owner and the admin through :any; the viewer refused by the hook",
    SLOW,
    async () => {
      const someoneElse = randomUUID();
      const cases: [Role, string, number][] = [
        ["member", inA.member.userId, 200],
        ["member", someoneElse, 403],
        ["admin", someoneElse, 200],
        ["owner", someoneElse, 200],
        ["viewer", inA.viewer.userId, 403],
      ];
      for (const [role, creator, status] of cases) {
        const response = await call(inA[role], "GET", at(orgA, `/test/owned/${creator}`));
        expect(
          response.status,
          `${role} on ${creator === someoneElse ? "someone else's" : "their own"}`,
        ).toBe(status);
        if (status === 403) expect(response.comparable()).toEqual(FORBIDDEN);
      }
    },
  );

  it(
    "a handler that forgets the resource check fails closed: its success becomes a 500 with the generic body",
    SLOW,
    async () => {
      const forgot = await call(inA.member, "GET", at(orgA, "/test/owned-forgetful"));
      expect(forgot.status).toBe(500);
      expect(forgot.comparable()).toEqual({
        error: { code: "internal_error", message: "Internal server error" },
      });
      expect(forgot.body).not.toContain("allowed");
      // Control: the viewer never reaches it (the hook's 403), and the route that does check answers 200.
      expect((await call(inA.viewer, "GET", at(orgA, "/test/owned-forgetful"))).status).toBe(403);
      expect(
        (await call(inA.member, "GET", at(orgA, `/test/owned/${inA.member.userId}`))).status,
      ).toBe(200);
    },
  );
});

describe("a VerifiedContext lives for one request: every request asks the database again (ADR 0002 rule 7)", () => {
  it(
    "a removed member gets the 404 on the very next request with the same session, and a re-added one is let in again",
    SLOW,
    async () => {
      const leaving = await person(orgA, "member");
      expect((await call(leaving, "GET", at(orgA, "/test/members"))).status).toBe(200);
      await owner.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        orgA,
        leaving.userId,
      ]);
      const next = await counted(() => call(leaving, "GET", at(orgA, "/test/members")));
      expect(next.response.status).toBe(404);
      expect(next.response.comparable()).toEqual(NOT_FOUND);
      expect(next.membership).toBe(1);
      await addMember(owner, orgA, leaving.userId, "viewer");
      expect((await call(leaving, "GET", at(orgA, "/test/members"))).status).toBe(200);
    },
  );

  it(
    "a role change takes effect on the next request: an admin demoted to member loses audit:read at once, and gets it back",
    SLOW,
    async () => {
      const changing = await person(orgA, "admin");
      expect((await call(changing, "GET", at(orgA, "/test/audit"))).status).toBe(200);
      await owner.query(
        "UPDATE memberships SET role = 'member' WHERE organization_id = $1 AND user_id = $2",
        [orgA, changing.userId],
      );
      expect((await call(changing, "GET", at(orgA, "/test/audit"))).status).toBe(403);
      await owner.query(
        "UPDATE memberships SET role = 'admin' WHERE organization_id = $1 AND user_id = $2",
        [orgA, changing.userId],
      );
      expect((await call(changing, "GET", at(orgA, "/test/audit"))).status).toBe(200);
    },
  );

  it(
    "two requests in a row each run exactly one membership statement: nothing is cached between them",
    SLOW,
    async () => {
      const first = await counted(() => call(inA.owner, "GET", at(orgA, "/test/members")));
      const second = await counted(() => call(inA.owner, "GET", at(orgA, "/test/members")));
      expect([first.membership, second.membership]).toEqual([1, 1]);
    },
  );

  it(
    "multi-tab: one session acts on two organizations in turn, each with its own context and no state between them",
    SLOW,
    async () => {
      const both = await person(orgA, "viewer");
      await addMember(owner, orgB, both.userId, "admin");
      const inOrgA = await call(both, "GET", at(orgA, "/test/audit"));
      const inOrgB = await call(both, "GET", at(orgB, "/test/audit"));
      const againA = await call(both, "GET", at(orgA, "/test/members"));
      expect([inOrgA.status, inOrgB.status, againA.status]).toEqual([403, 200, 200]);
      expect(JSON.parse(inOrgB.body)).toEqual({
        organization: { organizationId: orgB, userId: both.userId, role: "admin" },
      });
      expect(
        (JSON.parse(againA.body) as { organization: { role: string } }).organization.role,
      ).toBe("viewer");
    },
  );
});

describe("outside the group: no membership check and no organization (the retired spike S9's control, note N316)", () => {
  it(
    "a session route outside the group, called right after a group request on the same session, runs no membership statement and sees no organization",
    SLOW,
    async () => {
      const inside = await counted(() => call(inA.owner, "GET", at(orgA, "/test/members")));
      expect(inside.response.status).toBe(200);
      expect(inside.membership).toBe(1);
      const outside = await counted(() => call(inA.owner, "GET", "/test/outside-group"));
      expect(outside.response.status).toBe(200);
      expect(JSON.parse(outside.response.body)).toEqual({ organization: null });
      expect(outside.membership).toBe(0);
      // A user with no membership anywhere reaches it too: nothing about organizations is asked outside the group.
      const stranger = await counted(() => call(nobody, "GET", "/test/outside-group"));
      expect(stranger.response.status).toBe(200);
      expect(stranger.membership).toBe(0);
    },
  );
});

describe("HEAD and OPTIONS on organization URLs (the landing rows of note N214)", () => {
  it(
    "OPTIONS has no route anywhere: a member and a non-member get the identical generic 404, and no membership statement runs",
    SLOW,
    async () => {
      const member = await counted(() => call(inA.owner, "OPTIONS", at(orgA, "/test/audit")));
      const stranger = await counted(() => call(ownerOfB, "OPTIONS", at(orgA, "/test/audit")));
      expect(member.response.status).toBe(404);
      expect(member.response.comparable()).toEqual(NOT_FOUND);
      expect(stranger.response.comparable()).toEqual(member.response.comparable());
      expect(headersOf(stranger.response)).toEqual(headersOf(member.response));
      expect([member.membership, stranger.membership]).toEqual([0, 0]);
    },
  );

  it(
    "HEAD for a stranger is the 404 of its GET, with no body, after one membership statement",
    SLOW,
    async () => {
      const head = await counted(() => call(ownerOfB, "HEAD", at(orgA, "/test/members")));
      expect(head.response.status).toBe(404);
      expect(head.response.body).toBe("");
      expect(head.membership).toBe(1);
    },
  );
});
