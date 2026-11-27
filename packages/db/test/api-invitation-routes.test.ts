import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { verifyMembership, withOrganization, type Database } from "../src/index.js";
import { startApiServer, withinOneWindow, type ApiServer } from "./support/api-server.js";
import { AUDIT } from "./support/audit.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { at, caller, newPerson, type Person } from "./support/organization-http.js";
import { addMember, newOrganization, openDatabase } from "./support/seed.js";

// The routes with no organization of the orgs-and-invites step (stop 5; ADR 0011 rule 7 as amended on 2026-11-24; ADR 0014 D2, D3 and
// "Flows, routes and what a stranger learns"; register rows 10 to 12): the person's own organizations, and the invitation link's preview,
// accept and register. Hand-written cross-user tests (user A can neither list, create into nor accept for user B), the one 400 for every
// bad token, no address in any answer, no session from register, and the rate limits of ADR 0014 at their limits. Tokens, addresses,
// names and passwords are made at run time (rule 15) and looked for in the API's log at the end.

const SLOW = { timeout: 240_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let api: ApiServer;
const call = caller(() => api);
const secrets: string[] = [];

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
beforeEach(async (context) => {
  // Each test starts with empty counters, so one test's requests never meet another's limit.
  await owner.query("DELETE FROM rate_limits");
  context.onTestFailed(() => console.error(`--- the API child's log ---\n${api.logs()}`));
});

const json = (value: unknown) => ({ body: JSON.stringify(value) });
const parsed = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;
const unique = (label: string) => `${label}${randomBytes(9).toString("hex")}`;
const address = () => {
  const value = `${unique("invitee")}@example.test`;
  secrets.push(value);
  return value;
};
/** A strong password made at run time: 24 random characters plus a fixed tail, so the policy's rules all pass. */
const password = () => {
  const value = `${randomBytes(18).toString("base64url")}Aa1!`;
  secrets.push(value);
  return value;
};
const INVALID = {
  error: { code: "invalid_or_expired_invitation", message: "Invalid or expired invitation" },
};

/** An organization with an owner, and a pending invitation whose token we know (the job's hash, stored as the owner would see it). */
async function invited(role: "admin" | "member" | "viewer" = "member", email = address()) {
  const organizationId = (await newOrganization(owner, unique("Org "))).id;
  const ownerPerson = await newPerson(owner, database, organizationId, "owner");
  const context = (await verifyMembership(database, ownerPerson.userId, organizationId))!;
  const created = await withOrganization(database, context, (scope) =>
    scope.invitations.create({ email, role }, AUDIT),
  );
  if (!created.ok) throw new Error(created.reason);
  const token = randomBytes(32).toString("base64url");
  secrets.push(token);
  await owner.query("UPDATE invitations SET token_hash = $2 WHERE id = $1", [
    created.invitation.id,
    createHash("sha256").update(token).digest(),
  ]);
  const name = (
    await owner.query<{ name: string }>("SELECT name FROM organizations WHERE id = $1", [
      organizationId,
    ])
  ).rows[0]!.name;
  return {
    organizationId,
    email,
    token,
    id: created.invitation.id,
    ownerPerson,
    organizationName: name,
  };
}
/** A verified person with a session whose address is `email`. */
async function signedIn(email: string): Promise<Person> {
  const person = await newPerson(owner, database);
  await owner.query("UPDATE users SET email = $2, email_verified_at = now() WHERE id = $1", [
    person.userId,
    email,
  ]);
  return { ...person, email };
}
const membershipOf = async (organizationId: string, userId: string) =>
  (
    await owner.query<{ role: string }>(
      "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
      [organizationId, userId],
    )
  ).rows[0]?.role ?? null;

describe("GET and POST /organizations (session, withUser): A sees and creates only A's", () => {
  it(
    "POST creates an organization whose only owner is the caller (201); GET lists the caller's organizations and none of B's",
    SLOW,
    async () => {
      const a = await newPerson(owner, database);
      const b = await newPerson(owner, database);
      const created = await call(a, "POST", "/organizations", json({ name: "A's workspace" }));
      expect(created.status).toBe(201);
      const id = parsed(created)["id"] as string;
      expect(await membershipOf(id, a.userId)).toBe("owner");
      const bCreated = parsed(
        await call(b, "POST", "/organizations", json({ name: "B's workspace" })),
      )["id"] as string;
      const listA = parsed(await call(a, "GET", "/organizations"))["organizations"] as {
        id: string;
        role: string;
      }[];
      expect(listA).toEqual([expect.objectContaining({ id, role: "owner" })]);
      expect(JSON.stringify(listA)).not.toContain(bCreated);
      // B cannot create into A's organization through this route: the body names no organization, and the creator is always the caller.
      expect(await membershipOf(id, b.userId)).toBeNull();
      // With no session: 401.
      expect((await call(null, "GET", "/organizations")).status).toBe(401);
    },
  );

  it("a bad body is the generic 400: a blank name, an unknown key", SLOW, async () => {
    const a = await newPerson(owner, database);
    for (const body of [{ name: "   " }, { name: "X", ownerId: a.userId }]) {
      expect((await call(a, "POST", "/organizations", json(body))).status).toBe(400);
    }
  });
});

describe("POST /invitations/preview (public): the organization's name and the role, or the one 400", () => {
  it(
    "a live token: exactly { organizationName, role, roleLabel } (the label since stop 6b, N380); the address is not in the answer",
    SLOW,
    async () => {
      const inv = await invited("viewer");
      const response = await call(null, "POST", "/invitations/preview", json({ token: inv.token }));
      expect(response.status).toBe(200);
      expect(parsed(response)).toEqual({
        organizationName: inv.organizationName,
        role: "viewer",
        roleLabel: "Viewer",
      });
      expect(response.body).not.toContain(inv.email);
    },
  );

  it(
    "unknown, expired, revoked, used, malformed and missing tokens: the same 400 body",
    SLOW,
    async () => {
      const expired = await invited();
      await owner.query(
        "UPDATE invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1",
        [expired.id],
      );
      const revoked = await invited();
      await withOrganization(
        database,
        (await verifyMembership(database, revoked.ownerPerson.userId, revoked.organizationId))!,
        (s) => s.invitations.revoke(revoked.id, AUDIT),
      );
      const used = await invited();
      const usedBy = await signedIn(used.email);
      expect(
        (await call(usedBy, "POST", "/invitations/accept", json({ token: used.token }))).status,
      ).toBe(200);
      for (const body of [
        { token: randomBytes(32).toString("base64url") },
        { token: expired.token },
        { token: revoked.token },
        { token: used.token },
        // Malformed: six random characters, not the 43 of a token (made at run time, rule 15).
        { token: randomBytes(3).toString("hex") },
        {},
      ]) {
        const response = await call(null, "POST", "/invitations/preview", json(body));
        expect(response.status).toBe(400);
        expect(response.comparable()).toEqual(INVALID);
      }
    },
  );
});

describe("POST /invitations/accept (session): bound to the invited address (D3)", () => {
  it(
    "the invited person: 200 { organizationId }, the membership with the invited role",
    SLOW,
    async () => {
      const inv = await invited("admin");
      const person = await signedIn(inv.email);
      const response = await call(
        person,
        "POST",
        "/invitations/accept",
        json({ token: inv.token }),
      );
      expect(response.status).toBe(200);
      expect(parsed(response)).toEqual({ organizationId: inv.organizationId });
      expect(await membershipOf(inv.organizationId, person.userId)).toBe("admin");
    },
  );

  it(
    "cross-user: user A holding B's link cannot accept it for themselves (403, the address never named) and B still can",
    SLOW,
    async () => {
      const inv = await invited();
      const a = await newPerson(owner, database);
      const refused = await call(a, "POST", "/invitations/accept", json({ token: inv.token }));
      expect(refused.status).toBe(403);
      expect(refused.comparable()).toEqual({
        error: {
          code: "invitation_for_another_account",
          message: "This invitation is for another account",
        },
      });
      expect(refused.body).not.toContain(inv.email);
      expect(await membershipOf(inv.organizationId, a.userId)).toBeNull();
      const b = await signedIn(inv.email);
      expect(
        (await call(b, "POST", "/invitations/accept", json({ token: inv.token }))).status,
      ).toBe(200);
    },
  );

  it("an existing member: 409 already_member, and the invitation stays", SLOW, async () => {
    const inv = await invited("admin");
    const person = await signedIn(inv.email);
    await addMember(owner, inv.organizationId, person.userId, "viewer");
    const response = await call(person, "POST", "/invitations/accept", json({ token: inv.token }));
    expect(response.status).toBe(409);
    expect(response.comparable()).toEqual({
      error: { code: "already_member", message: "Already a member" },
    });
    expect(await membershipOf(inv.organizationId, person.userId)).toBe("viewer");
    expect((await owner.query("SELECT 1 FROM invitations WHERE id = $1", [inv.id])).rowCount).toBe(
      1,
    );
  });

  it("a bad token: the one 400; no session: 401", SLOW, async () => {
    const person = await newPerson(owner, database);
    const response = await call(
      person,
      "POST",
      "/invitations/accept",
      json({ token: randomBytes(32).toString("base64url") }),
    );
    expect(response.status).toBe(400);
    expect(response.comparable()).toEqual(INVALID);
    expect((await call(null, "POST", "/invitations/accept", json({ token: "x" }))).status).toBe(
      401,
    );
  });
});

describe("POST /invitations/register (public): the policy and the gate as verify, no session", () => {
  it(
    "a new person: 201 { status: registered }, no Set-Cookie, no session row; the user verified and a member",
    SLOW,
    async () => {
      const inv = await invited("viewer");
      const response = await call(
        null,
        "POST",
        "/invitations/register",
        json({ token: inv.token, name: "New Person", password: password() }),
      );
      expect(response.status).toBe(201);
      expect(parsed(response)).toEqual({ status: "registered" });
      expect(response.headers["set-cookie"]).toBeUndefined();
      const user = (
        await owner.query<{ id: string; verified: boolean }>(
          "SELECT id, email_verified_at IS NOT NULL AS verified FROM users WHERE lower(email) = lower($1)",
          [inv.email],
        )
      ).rows[0]!;
      expect(user.verified).toBe(true);
      expect(
        (await owner.query("SELECT 1 FROM sessions WHERE user_id = $1", [user.id])).rowCount,
      ).toBe(0);
      expect(await membershipOf(inv.organizationId, user.id)).toBe("viewer");
    },
  );

  it(
    "an unverified account is adopted with the same 201 body; a verified one gets 409 log_in_to_accept and the invitation stays",
    SLOW,
    async () => {
      const adopted = await invited();
      await owner.query("INSERT INTO users (email, name) VALUES ($1, 'Signed Up')", [
        adopted.email,
      ]);
      const a = await call(
        null,
        "POST",
        "/invitations/register",
        json({ token: adopted.token, name: "Invitee", password: password() }),
      );
      expect(a.status).toBe(201);
      expect(a.comparable()).toEqual({ status: "registered" });
      const verified = await invited();
      await signedIn(verified.email);
      const v = await call(
        null,
        "POST",
        "/invitations/register",
        json({ token: verified.token, name: "Someone", password: password() }),
      );
      expect(v.status).toBe(409);
      expect(v.comparable()).toEqual({
        error: { code: "log_in_to_accept", message: "Log in to accept the invitation" },
      });
      expect(
        (await owner.query("SELECT 1 FROM invitations WHERE id = $1", [verified.id])).rowCount,
      ).toBe(1);
    },
  );

  it(
    "the policy: a short password 400 password_too_short; the address's local part 400 password_rejected and nothing written; a bad token the one 400",
    SLOW,
    async () => {
      const inv = await invited();
      const short = await call(
        null,
        "POST",
        "/invitations/register",
        json({ token: inv.token, name: "P", password: randomBytes(3).toString("hex") }),
      );
      expect(short.status).toBe(400);
      expect(parsed(short)["error"]).toMatchObject({ code: "password_too_short" });
      const local = inv.email.split("@")[0]!;
      const same = await call(
        null,
        "POST",
        "/invitations/register",
        json({ token: inv.token, name: "P", password: local }),
      );
      expect(same.status).toBe(400);
      expect(parsed(same)["error"]).toMatchObject({ code: "password_rejected" });
      expect(
        (await owner.query("SELECT 1 FROM users WHERE lower(email) = lower($1)", [inv.email]))
          .rowCount,
      ).toBe(0);
      const bad = await call(
        null,
        "POST",
        "/invitations/register",
        json({ token: randomBytes(32).toString("base64url"), name: "P", password: password() }),
      );
      expect(bad.status).toBe(400);
      expect(bad.comparable()).toEqual(INVALID);
    },
  );
});

describe("the rate limits of ADR 0014, at their limits", () => {
  it(
    "preview, accept and register share 30 per 15 minutes per client address: the 31st request is 429",
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        for (let i = 0; i < 30; i += 1) {
          const r = await call(
            null,
            "POST",
            "/invitations/preview",
            json({ token: randomBytes(32).toString("base64url") }),
          );
          expect(r.status, `request ${i + 1}`).toBe(400);
        }
        expect(
          (
            await call(
              null,
              "POST",
              "/invitations/register",
              json({ token: "x", name: "P", password: password() }),
            )
          ).status,
        ).toBe(429);
      });
    },
  );

  it(
    "organization create: 10 a day per user; the 11th is 429, and another user is not limited",
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        const a = await newPerson(owner, database);
        for (let i = 0; i < 10; i += 1) {
          expect((await call(a, "POST", "/organizations", json({ name: `Org ${i}` }))).status).toBe(
            201,
          );
        }
        expect(
          (await call(a, "POST", "/organizations", json({ name: "One too many" }))).status,
        ).toBe(429);
        const b = await newPerson(owner, database);
        expect((await call(b, "POST", "/organizations", json({ name: "B" }))).status).toBe(201);
      });
    },
  );

  it(
    "invitation create: 20 an hour per actor (the 21st is 429); 50 a day per organization (another actor's 51st for it is 429)",
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        const organizationId = (await newOrganization(owner)).id;
        const actors = [
          await newPerson(owner, database, organizationId, "owner"),
          await newPerson(owner, database, organizationId, "admin"),
          await newPerson(owner, database, organizationId, "admin"),
        ];
        const invite = (who: Person) =>
          call(
            who,
            "POST",
            at(organizationId, "/invitations"),
            json({ email: address(), role: "viewer" }),
          );
        for (let i = 0; i < 20; i += 1) expect((await invite(actors[0]!)).status).toBe(201);
        expect((await invite(actors[0]!)).status).toBe(429);
        for (let i = 0; i < 20; i += 1) expect((await invite(actors[1]!)).status).toBe(201);
        // 41 counted for the organization (20 + the refused 21st + 20); 9 more reach 50, the next is over.
        for (let i = 0; i < 9; i += 1) expect((await invite(actors[2]!)).status).toBe(201);
        expect((await invite(actors[2]!)).status).toBe(429);
      });
    },
  );
});

describe("nothing personal in any log line (run-time sentinels)", () => {
  it("no token, address or password of this file appears in the API's log", SLOW, async () => {
    await api.flushLogs();
    const logs = api.logs();
    expect(secrets.length).toBeGreaterThan(20);
    for (const value of secrets) expect(logs).not.toContain(value);
  });
});
