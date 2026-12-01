import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { Role } from "@saas/shared";
import type { Database } from "../src/index.js";
import { startApiServer, type ApiServer } from "./support/api-server.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import {
  BAD_REQUEST,
  FORBIDDEN,
  NOT_FOUND,
  at,
  caller,
  newPerson,
  type Person,
} from "./support/organization-http.js";
import { newOrganization, openDatabase } from "./support/seed.js";

// The organization routes through the REAL API (the child test server, real sessions), orgs-and-invites stop 5; ADR 0014 "Flows, routes";
// ADR 0004's amendment (D10, D13); the one mapping of apps/api/src/organizations/answers.ts. Each route as each role with a negative control,
// each refusal with its fixed body, and three properties generated over the route table: CSRF on every non-GET, no-store on every route,
// nothing personal in any log line. Every address and name is made at run time (rule 15). Each case builds its own team, so no case depends
// on another.

const SLOW = { timeout: 180_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let api: ApiServer;
const call = caller(() => api);
const ROLES: readonly Role[] = ["owner", "admin", "member", "viewer"];
/** Every person created, for the log check at the end. */
const everyone: Person[] = [];

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 2);
  database = app.database;
  api = await startApiServer(clones, clone);
}, SLOW.timeout);
afterAll(async () => {
  await api?.stop();
  await app?.close();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);
beforeEach((context) => {
  context.onTestFailed(() => console.error(`--- the API child's log ---\n${api.logs()}`));
});

const json = (value: unknown) => ({ body: JSON.stringify(value) });
const parsed = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;
const fixed = (code: string, message: string) => ({ error: { code, message } });

/** A fresh organization with one person of each role (and a second owner when asked). */
async function team(options: { secondOwner?: boolean } = {}) {
  const organizationId = (await newOrganization(owner, `Org ${randomBytes(4).toString("hex")}`)).id;
  const people = {} as Record<Role, Person> & { owner2?: Person };
  for (const role of ROLES) people[role] = await newPerson(owner, database, organizationId, role);
  if (options.secondOwner)
    people.owner2 = await newPerson(owner, database, organizationId, "owner");
  everyone.push(...Object.values(people));
  return { organizationId, people };
}
const roleOf = async (organizationId: string, userId: string) =>
  (
    await owner.query<{ role: string }>(
      "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
      [organizationId, userId],
    )
  ).rows[0]?.role ?? null;

describe("GET …/membership (organization:read, every role: D10)", () => {
  it.each(ROLES)(
    "as the %s: 200, the organization, the role and the permissions authorize grants",
    SLOW,
    async (role) => {
      const t = await team();
      const response = await call(t.people[role], "GET", at(t.organizationId, "/membership"));
      expect(response.status).toBe(200);
      const body = parsed(response);
      expect(body["organizationId"]).toBe(t.organizationId);
      expect(body["role"]).toBe(role);
      expect(body["permissions"]).toContain("organization:read");
      expect((body["permissions"] as string[]).includes("member:read_email")).toBe(
        role === "owner" || role === "admin",
      );
      // Stop 6b (N380): the roles this caller may invite, with their labels, by hand; never owner.
      const invitable: Record<Role, string[]> = {
        owner: ["admin", "member", "viewer"],
        admin: ["member", "viewer"],
        member: [],
        viewer: [],
      };
      expect((body["invitableRoles"] as { id: string }[]).map((option) => option.id)).toEqual(
        invitable[role],
      );
    },
  );
});

describe("GET …/members (member:read; the address only with member:read_email: D13)", () => {
  it.each(ROLES)(
    "as the %s: every member with id, name, role and joined date; an email key exactly for owner and admin",
    SLOW,
    async (role) => {
      const t = await team();
      const response = await call(t.people[role], "GET", at(t.organizationId, "/members"));
      expect(response.status).toBe(200);
      const members = parsed(response)["members"] as Record<string, unknown>[];
      expect(members.map((m) => m["userId"]).sort()).toEqual(
        ROLES.map((r) => t.people[r].userId).sort(),
      );
      const managing = role === "owner" || role === "admin";
      expect(response.body.includes('"email"')).toBe(managing);
      for (const r of ROLES) {
        expect(response.body.includes(t.people[r].email)).toBe(managing);
        expect(response.body).toContain(t.people[r].name);
      }
    },
  );
});

describe("PATCH …/members/:userId (member:update_role)", () => {
  it("an owner promotes a member to admin: 204, and the role changed", SLOW, async () => {
    const t = await team();
    const response = await call(
      t.people.owner,
      "PATCH",
      at(t.organizationId, `/members/${t.people.member.userId}`),
      json({ role: "admin" }),
    );
    expect(response.status).toBe(204);
    expect(await roleOf(t.organizationId, t.people.member.userId)).toBe("admin");
  });

  it("an admin may not grant admin: 403, the generic body, nothing changed", SLOW, async () => {
    const t = await team();
    const response = await call(
      t.people.admin,
      "PATCH",
      at(t.organizationId, `/members/${t.people.member.userId}`),
      json({ role: "admin" }),
    );
    expect(response.status).toBe(403);
    expect(response.comparable()).toEqual(FORBIDDEN);
    expect(await roleOf(t.organizationId, t.people.member.userId)).toBe("member");
  });

  it.each(["member", "viewer"] as const)(
    "a %s has no member:update_role: the hook's 403",
    SLOW,
    async (role) => {
      const t = await team();
      const response = await call(
        t.people[role],
        "PATCH",
        at(t.organizationId, `/members/${t.people.viewer.userId}`),
        json({ role: "member" }),
      );
      expect(response.status).toBe(403);
      expect(response.comparable()).toEqual(FORBIDDEN);
    },
  );

  it(
    "the only owner demoting themselves: 409 last_owner, a fixed body; control: with a second owner it is 204",
    SLOW,
    async () => {
      const t = await team();
      const refused = await call(
        t.people.owner,
        "PATCH",
        at(t.organizationId, `/members/${t.people.owner.userId}`),
        json({ role: "admin" }),
      );
      expect(refused.status).toBe(409);
      expect(refused.comparable()).toEqual(
        fixed("last_owner", "The organization must keep at least one owner"),
      );
      expect(await roleOf(t.organizationId, t.people.owner.userId)).toBe("owner");
      const two = await team({ secondOwner: true });
      const allowed = await call(
        two.people.owner,
        "PATCH",
        at(two.organizationId, `/members/${two.people.owner.userId}`),
        json({ role: "admin" }),
      );
      expect(allowed.status).toBe(204);
    },
  );

  it(
    "an unknown member, a member of another organization and a malformed id: the one 404; a bad body: the generic 400",
    SLOW,
    async () => {
      const t = await team();
      const other = await team();
      for (const target of [randomUUID(), other.people.member.userId, "not-a-uuid"]) {
        const response = await call(
          t.people.owner,
          "PATCH",
          at(t.organizationId, `/members/${target}`),
          json({ role: "viewer" }),
        );
        expect(response.status, target).toBe(404);
        expect(response.comparable()).toEqual(NOT_FOUND);
      }
      expect(await roleOf(other.organizationId, other.people.member.userId)).toBe("member");
      for (const body of [{ role: "superuser" }, { role: "viewer", extra: 1 }, {}]) {
        const response = await call(
          t.people.owner,
          "PATCH",
          at(t.organizationId, `/members/${t.people.member.userId}`),
          json(body),
        );
        expect(response.status).toBe(400);
        expect(response.comparable()).toEqual(BAD_REQUEST);
      }
    },
  );
});

describe("DELETE …/members/:userId (member:remove) and DELETE …/membership (member:leave)", () => {
  it(
    "an admin removes a viewer: 204; an admin removing an owner: 403; removing oneself through remove: 403",
    SLOW,
    async () => {
      const t = await team();
      expect(
        (
          await call(
            t.people.admin,
            "DELETE",
            at(t.organizationId, `/members/${t.people.viewer.userId}`),
          )
        ).status,
      ).toBe(204);
      expect(await roleOf(t.organizationId, t.people.viewer.userId)).toBeNull();
      const owner403 = await call(
        t.people.admin,
        "DELETE",
        at(t.organizationId, `/members/${t.people.owner.userId}`),
      );
      expect(owner403.status).toBe(403);
      expect(owner403.comparable()).toEqual(FORBIDDEN);
      const self = await call(
        t.people.admin,
        "DELETE",
        at(t.organizationId, `/members/${t.people.admin.userId}`),
      );
      expect(self.status).toBe(403);
      expect(await roleOf(t.organizationId, t.people.admin.userId)).toBe("admin");
    },
  );

  it.each(["admin", "member", "viewer"] as const)(
    "a %s leaves: 204, and the membership is gone",
    SLOW,
    async (role) => {
      const t = await team();
      expect(
        (await call(t.people[role], "DELETE", at(t.organizationId, "/membership"))).status,
      ).toBe(204);
      expect(await roleOf(t.organizationId, t.people[role].userId)).toBeNull();
    },
  );

  it(
    "the only owner leaving: 409 last_owner; control: a second owner lets them",
    SLOW,
    async () => {
      const t = await team();
      const refused = await call(t.people.owner, "DELETE", at(t.organizationId, "/membership"));
      expect(refused.status).toBe(409);
      expect(refused.comparable()).toEqual(
        fixed("last_owner", "The organization must keep at least one owner"),
      );
      const two = await team({ secondOwner: true });
      expect(
        (await call(two.people.owner, "DELETE", at(two.organizationId, "/membership"))).status,
      ).toBe(204);
    },
  );
});

describe("invitations: GET (invitation:read), POST (invitation:create), DELETE …/:invitationId (invitation:revoke)", () => {
  const address = () => `invitee-${randomBytes(6).toString("hex")}@example.test`;

  it(
    "an admin invites: 201, the invitation's shape with sent false; the owner lists it; a member may not list (403)",
    SLOW,
    async () => {
      const t = await team();
      const email = address();
      const created = await call(
        t.people.admin,
        "POST",
        at(t.organizationId, "/invitations"),
        json({ email, role: "member" }),
      );
      expect(created.status).toBe(201);
      const body = parsed(created);
      expect(Object.keys(body).sort()).toEqual([
        "canRevoke",
        "createdAt",
        "email",
        "expired",
        "expiresAt",
        "id",
        "invitedByUserId",
        "role",
        "roleLabel",
        "sent",
      ]);
      expect(body).toMatchObject({
        email,
        role: "member",
        invitedByUserId: t.people.admin.userId,
        sent: false,
        expired: false,
      });
      const listed = await call(t.people.owner, "GET", at(t.organizationId, "/invitations"));
      expect(listed.status).toBe(200);
      expect((parsed(listed)["invitations"] as { id: string }[]).map((i) => i.id)).toEqual([
        body["id"],
      ]);
      expect(
        (await call(t.people.member, "GET", at(t.organizationId, "/invitations"))).status,
      ).toBe(403);
    },
  );

  it(
    "the same 201 whether or not the address has an account (ADR 0002 rule 5): identical apart from ids, times and the address",
    SLOW,
    async () => {
      const t = await team();
      const withAccount = await newPerson(owner, database);
      const a = parsed(
        await call(
          t.people.owner,
          "POST",
          at(t.organizationId, "/invitations"),
          json({ email: withAccount.email, role: "viewer" }),
        ),
      );
      const b = parsed(
        await call(
          t.people.owner,
          "POST",
          at(t.organizationId, "/invitations"),
          json({ email: address(), role: "viewer" }),
        ),
      );
      const shape = (x: Record<string, unknown>) => ({
        ...x,
        id: "",
        email: "",
        createdAt: "",
        expiresAt: "",
      });
      expect(shape(a)).toEqual(shape(b));
    },
  );

  it(
    "409s with fixed bodies: a member's address (already_member), a second invitation (invitation_pending); owner role and an admin granting admin refused",
    SLOW,
    async () => {
      const t = await team();
      const member = await call(
        t.people.owner,
        "POST",
        at(t.organizationId, "/invitations"),
        json({ email: t.people.viewer.email, role: "member" }),
      );
      expect(member.status).toBe(409);
      expect(member.comparable()).toEqual(fixed("already_member", "Already a member"));
      const email = address();
      expect(
        (
          await call(
            t.people.owner,
            "POST",
            at(t.organizationId, "/invitations"),
            json({ email, role: "member" }),
          )
        ).status,
      ).toBe(201);
      const pending = await call(
        t.people.owner,
        "POST",
        at(t.organizationId, "/invitations"),
        json({ email, role: "member" }),
      );
      expect(pending.status).toBe(409);
      expect(pending.comparable()).toEqual(
        fixed("invitation_pending", "An invitation to this address is pending"),
      );
      expect(pending.body).not.toContain(email);
      const ownerRole = await call(
        t.people.owner,
        "POST",
        at(t.organizationId, "/invitations"),
        json({ email: address(), role: "owner" }),
      );
      expect(ownerRole.status).toBe(400);
      const adminAdmin = await call(
        t.people.admin,
        "POST",
        at(t.organizationId, "/invitations"),
        json({ email: address(), role: "admin" }),
      );
      expect(adminAdmin.status).toBe(403);
      expect(adminAdmin.comparable()).toEqual(FORBIDDEN);
    },
  );

  it.each(["member", "viewer"] as const)(
    "a %s may not invite: the hook's 403, and no invitation is written",
    SLOW,
    async (role) => {
      const t = await team();
      const response = await call(
        t.people[role],
        "POST",
        at(t.organizationId, "/invitations"),
        json({ email: address(), role: "viewer" }),
      );
      expect(response.status).toBe(403);
      expect(response.comparable()).toEqual(FORBIDDEN);
      const rows = await owner.query("SELECT 1 FROM invitations WHERE organization_id = $1", [
        t.organizationId,
      ]);
      expect(rows.rowCount).toBe(0);
    },
  );

  it("revoke: 204; again: the one 404; a member: the hook's 403", SLOW, async () => {
    const t = await team();
    const id = parsed(
      await call(
        t.people.owner,
        "POST",
        at(t.organizationId, "/invitations"),
        json({ email: address(), role: "viewer" }),
      ),
    )["id"] as string;
    expect(
      (await call(t.people.member, "DELETE", at(t.organizationId, `/invitations/${id}`))).status,
    ).toBe(403);
    expect(
      (await call(t.people.admin, "DELETE", at(t.organizationId, `/invitations/${id}`))).status,
    ).toBe(204);
    const again = await call(t.people.admin, "DELETE", at(t.organizationId, `/invitations/${id}`));
    expect(again.status).toBe(404);
    expect(again.comparable()).toEqual(NOT_FOUND);
  });
});

// Stop 6b (the owner's decision N380): the web HIDES what the list says the caller may not do. Hiding is display; each case the display
// hides is refused by the server too, tested here beside the display tests of apps/web (test/screens/members.test.tsx and
// test/screens/invitations.test.tsx), whatever the list showed.
describe("the server refuses what the member and invitation lists hide (stop 6b)", () => {
  const address = () => `invitee-${randomBytes(6).toString("hex")}@example.test`;

  it(
    "an admin acting on an admin: changing their role and removing them are each 403, nothing changed",
    SLOW,
    async () => {
      const t = await team();
      const other = await newPerson(owner, database, t.organizationId, "admin");
      const change = await call(
        t.people.admin,
        "PATCH",
        at(t.organizationId, `/members/${other.userId}`),
        json({ role: "member" }),
      );
      expect(change.status).toBe(403);
      const remove = await call(
        t.people.admin,
        "DELETE",
        at(t.organizationId, `/members/${other.userId}`),
      );
      expect(remove.status).toBe(403);
      expect(await roleOf(t.organizationId, other.userId)).toBe("admin");
    },
  );

  it(
    "an admin revoking an ADMIN invitation: 403, and it is still there; control: the owner may (204)",
    SLOW,
    async () => {
      const t = await team();
      const id = parsed(
        await call(
          t.people.owner,
          "POST",
          at(t.organizationId, "/invitations"),
          json({ email: address(), role: "admin" }),
        ),
      )["id"] as string;
      const listed = parsed(
        await call(t.people.admin, "GET", at(t.organizationId, "/invitations")),
      );
      expect(
        (listed["invitations"] as { id: string; canRevoke: boolean }[]).find((i) => i.id === id)
          ?.canRevoke,
      ).toBe(false);
      expect(
        (await call(t.people.admin, "DELETE", at(t.organizationId, `/invitations/${id}`))).status,
      ).toBe(403);
      expect(
        (await call(t.people.owner, "DELETE", at(t.organizationId, `/invitations/${id}`))).status,
      ).toBe(204);
    },
  );

  it(
    "the list's actions match the server for the admin: none on the owner, change and remove on a member",
    SLOW,
    async () => {
      const t = await team();
      const members = parsed(await call(t.people.admin, "GET", at(t.organizationId, "/members")))[
        "members"
      ] as {
        userId: string;
        assignableRoles: { id: string }[];
        canRemove: boolean;
        leave?: string;
      }[];
      const row = (userId: string) => members.find((m) => m.userId === userId)!;
      expect(row(t.people.owner.userId)).toMatchObject({ assignableRoles: [], canRemove: false });
      expect(row(t.people.member.userId).assignableRoles.map((o) => o.id)).toEqual([
        "member",
        "viewer",
      ]);
      expect(row(t.people.member.userId).canRemove).toBe(true);
      expect(row(t.people.admin.userId).leave).toBe("allowed");
      const ownerView = parsed(await call(t.people.owner, "GET", at(t.organizationId, "/members")))[
        "members"
      ] as { userId: string; leave?: string }[];
      // The only owner: the list says last_owner, and leaving IS 409 last_owner (the test above, "the only owner leaving").
      expect(ownerView.find((m) => m.userId === t.people.owner.userId)?.leave).toBe("last_owner");
    },
  );
});

describe("settings: GET (settings:read) and PATCH (settings:update)", () => {
  it(
    "an admin reads the name and renames it (204); a member may do neither (403); a bad body is the generic 400",
    SLOW,
    async () => {
      const t = await team();
      const read = await call(t.people.admin, "GET", at(t.organizationId, "/settings"));
      expect(read.status).toBe(200);
      expect(Object.keys(parsed(read))).toEqual(["name"]);
      const name = `Renamed ${randomBytes(3).toString("hex")}`;
      expect(
        (await call(t.people.admin, "PATCH", at(t.organizationId, "/settings"), json({ name })))
          .status,
      ).toBe(204);
      expect(
        parsed(await call(t.people.owner, "GET", at(t.organizationId, "/settings")))["name"],
      ).toBe(name);
      expect((await call(t.people.member, "GET", at(t.organizationId, "/settings"))).status).toBe(
        403,
      );
      expect(
        (
          await call(
            t.people.viewer,
            "PATCH",
            at(t.organizationId, "/settings"),
            json({ name: "x" }),
          )
        ).status,
      ).toBe(403);
      const bad = await call(
        t.people.owner,
        "PATCH",
        at(t.organizationId, "/settings"),
        json({ name: "   " }),
      );
      expect(bad.status).toBe(400);
      expect(bad.comparable()).toEqual(BAD_REQUEST);
    },
  );
});

describe("generated over the route table: CSRF on every non-GET, no-store on every route", () => {
  interface Entry {
    method: string;
    url: string;
    policy: string;
    csrf: string;
  }
  const pathFor = (url: string, organizationId: string) =>
    url.replace(":organizationId", organizationId).replace(/:[A-Za-z]+/g, () => randomUUID());

  it(
    "every checked route refuses a request without the CSRF token (session and organization routes) or without the origin headers (every route); the routes of stop 5 and the project writes (projects stop 3) are among them",
    SLOW,
    async () => {
      const t = await team();
      const routes = (JSON.parse((await call(null, "GET", "/test/routes")).body) as Entry[]).filter(
        (entry) => entry.csrf === "checked" && !entry.url.startsWith("/test"),
      );
      const keys = routes.map((e) => `${e.method} ${e.url}`);
      for (const expected of [
        "POST /organizations",
        "POST /invitations/accept",
        "POST /invitations/preview",
        "POST /invitations/register",
        "PATCH /organizations/:organizationId/members/:userId",
        "DELETE /organizations/:organizationId/members/:userId",
        "DELETE /organizations/:organizationId/membership",
        "POST /organizations/:organizationId/invitations",
        "DELETE /organizations/:organizationId/invitations/:invitationId",
        "PATCH /organizations/:organizationId/settings",
        "POST /organizations/:organizationId/projects",
        "PATCH /organizations/:organizationId/projects/:projectId",
        "DELETE /organizations/:organizationId/projects/:projectId",
      ]) {
        expect(keys).toContain(expected);
      }
      for (const entry of routes) {
        const path = pathFor(entry.url, t.organizationId);
        // Layer 1 on every checked route, public ones included: no Origin and no Sec-Fetch-Site.
        const noOrigin = await call(t.people.owner, entry.method, path, {
          body: "{}",
          headers: { origin: "", "sec-fetch-site": "" },
        });
        // An empty header counts as present but wrong (not same-origin), which layer 1 refuses with the same body.
        expect(noOrigin.status, `${entry.method} ${entry.url} layer 1`).toBe(403);
        expect(noOrigin.comparable()).toEqual(fixed("csrf_rejected", "Request rejected"));
        if (entry.policy === "public") continue;
        // Layer 2 on session and organization routes: the session's cookie but no X-CSRF-Token.
        const noToken = await call(t.people.owner, entry.method, path, {
          body: "{}",
          headers: { "x-csrf-token": "" },
        });
        expect(noToken.status, `${entry.method} ${entry.url} layer 2`).toBe(403);
        expect(noToken.comparable()).toEqual(fixed("csrf_rejected", "Request rejected"));
      }
      // CONTROL: nothing changed in the organization (the refusals came before any handler).
      for (const role of ROLES)
        expect(await roleOf(t.organizationId, t.people[role].userId)).toBe(role);
    },
  );

  it(
    "every route answers with Cache-Control: no-store and nosniff, success or refusal",
    SLOW,
    async () => {
      const t = await team();
      const routes = (JSON.parse((await call(null, "GET", "/test/routes")).body) as Entry[]).filter(
        (entry) => !entry.url.startsWith("/test"),
      );
      for (const entry of routes) {
        const response = await call(
          t.people.viewer,
          entry.method,
          pathFor(entry.url, t.organizationId),
          ["GET", "HEAD"].includes(entry.method) ? {} : { body: "{}" },
        );
        expect(response.headers["cache-control"], `${entry.method} ${entry.url}`).toBe("no-store");
        expect(response.headers["x-content-type-options"], `${entry.method} ${entry.url}`).toBe(
          "nosniff",
        );
      }
    },
  );
});

describe("nothing personal in any log line (run-time sentinels)", () => {
  it(
    "no address or name of any person this file created appears in the API's log",
    SLOW,
    async () => {
      await api.flushLogs();
      const logs = api.logs();
      expect(everyone.length).toBeGreaterThan(20);
      for (const person of everyone) {
        expect(logs).not.toContain(person.email);
        expect(logs).not.toContain(person.name);
      }
    },
  );
});
