import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { DEMO_STORAGE_FUSE_BYTES } from "@saas/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { readDatabaseStorage, type Database } from "../src/index.js";
import {
  API_ORIGIN,
  COOKIE_NAME,
  startApiServer,
  withinOneWindow,
  type ApiResponse,
  type ApiServer,
} from "./support/api-server.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { at, caller, newPerson, type Person } from "./support/organization-http.js";
import { newOrganization, openDatabase } from "./support/seed.js";

// THE DEMO ROUTES through the real API on a real database (going-public stop 6.2; ADR 0016's amendments of 2026-12-22; brief notes N449 to
// N451). The child runs with DEMO_ENABLED=true and TRUSTED_PROXY_HOPS=1, so each test chooses its client address with X-Forwarded-For, as
// Caddy would. Windows move by writing counter rows as the migration role: no sleeps and no clock. Tokens, cookies, addresses and passwords
// are made at run time (CLAUDE.md rule 15).
//
// What it holds, each with the mutation that turns it red (N451): POST /demo (201, the session, the demo), its address buckets (M6), the
// global cap under 25 concurrent starts (M5), the storage fuse (above the limit, an unreadable size, exactly at the limit, and the real
// reading; M-fuse), POST /demo/switch and its one refusal, the per-demo write bucket on every audited route (M17) and the invitation
// bucket, the reserved domain (M9), and the refusals for a demo account (change password, create an organization M12, forgot-password
// and resend M13), with log out everywhere allowed (Q4). Each refusal has its control.

const SLOW = { timeout: 300_000 };
const limiterIt = (name: string, body: () => Promise<void>, timeout = SLOW.timeout) =>
  it(name, () => withinOneWindow(owner, body), timeout);
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let api: ApiServer;
const call = caller(() => api);

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 2);
  database = app.database;
  api = await startApiServer(clones, clone, { trustedProxyHops: 1, demo: true });
}, SLOW.timeout);
afterAll(async () => {
  await api?.stop();
  await app?.close();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);
beforeEach(async (context) => {
  await owner.query("DELETE FROM rate_limits");
  context.onTestFailed(() => console.error(`--- the API child's log ---\n${api.logs()}`));
});

const anIp = () => `198.51.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
const json = (value: unknown) => JSON.stringify(value);
const parsed = (response: ApiResponse) => JSON.parse(response.body) as Record<string, unknown>;
const DAY = 86_400;

/** POST /demo from one client address, as the start screen sends it. */
const startFrom = (server: ApiServer, ip: string, body = "{}") =>
  server.request("POST", "/demo", {
    headers: {
      origin: API_ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "x-forwarded-for": ip,
    },
    body,
  });

/** The visitor of a 201: their session as a Person (the cookie the answer set, the CSRF token it gave). */
function visitorOf(response: ApiResponse): Person & { organizationId: string; expiresAt: string } {
  const cookies = ([] as string[]).concat(response.headers["set-cookie"] ?? []);
  const raw = cookies
    .map((line) => new RegExp(`^${COOKIE_NAME}=([^;]+)`).exec(line)?.[1])
    .find(Boolean);
  if (raw === undefined) throw new Error("no session cookie");
  const body = parsed(response) as {
    organizationId: string;
    userId: string;
    expiresAt: string;
    csrfToken: string;
  };
  return {
    userId: body.userId,
    email: "",
    name: "",
    cookie: `${COOKIE_NAME}=${raw}`,
    token: body.csrfToken,
    organizationId: body.organizationId,
    expiresAt: body.expiresAt,
  };
}

async function newDemo(server: ApiServer = api) {
  const response = await startFrom(server, anIp());
  expect(response.status, response.body).toBe(201);
  return visitorOf(response);
}

const count = async (sql: string, values: unknown[] = []): Promise<number> =>
  Number((await owner.query<{ n: string }>(sql, values)).rows[0]!.n);
const demos = () => count("SELECT count(*) AS n FROM demo_organizations");
const globalPlaces = () =>
  count("SELECT coalesce(sum(count), 0) AS n FROM rate_limits WHERE bucket = 'demo-start-global'");

/** The other people of a demo, by the migration role: every member but `except`. */
async function peopleOf(organizationId: string, except: string): Promise<string[]> {
  const { rows } = await owner.query<{ user_id: string }>(
    "SELECT user_id::text FROM memberships WHERE organization_id = $1 AND user_id <> $2 ORDER BY user_id",
    [organizationId, except],
  );
  return rows.map((row) => row.user_id);
}

/** Sets a demo's bucket to `value` for today's window, as the limiter would have written it (the keyed hash of `demo|<organization>`). */
async function fillDemoBucket(bucket: string, organizationId: string, value: number) {
  const keyHash = createHmac("sha256", api.rateLimitKey).update(`demo|${organizationId}`).digest();
  await owner.query(
    `INSERT INTO rate_limits (bucket, key_hash, window_start, count)
     VALUES ($1, $2, to_timestamp(floor(extract(epoch from now()) / ${DAY}) * ${DAY}), $3)
     ON CONFLICT (bucket, key_hash, window_start) DO UPDATE SET count = excluded.count`,
    [bucket, keyHash, value],
  );
}

describe("POST /demo: a private demo for one click", () => {
  limiterIt(
    "201: the demo, a session for its owner, clamped to the demo's end, and GET /auth/me says so",
    async () => {
      const before = await demos();
      const visitor = await newDemo();
      expect(await demos()).toBe(before + 1);
      const { rows } = await owner.query<{ expires_at: Date; role: string; abs: Date }>(
        `SELECT d.expires_at, m.role, s.absolute_expires_at AS abs
         FROM demo_organizations d
         JOIN memberships m ON m.organization_id = d.organization_id AND m.user_id = $2
         JOIN sessions s ON s.user_id = $2
        WHERE d.organization_id = $1`,
        [visitor.organizationId, visitor.userId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.role).toBe("owner");
      expect(new Date(visitor.expiresAt).getTime()).toBe(rows[0]!.expires_at.getTime());
      expect(rows[0]!.abs.getTime()).toBeLessThanOrEqual(rows[0]!.expires_at.getTime());
      const me = await call(visitor, "GET", "/auth/me");
      expect(me.status).toBe(200);
      expect(parsed(me)["demo"]).toEqual({
        organizationId: visitor.organizationId,
        expiresAt: visitor.expiresAt,
      });
      // It is the owner of its own organization: the organization routes answer.
      expect((await call(visitor, "GET", at(visitor.organizationId, "/members"))).status).toBe(200);
    },
  );

  it("control: a real account's GET /auth/me has demo null, and GET /auth/options says the demo is offered", async () => {
    const real = await newPerson(owner, database);
    const me = await call(real, "GET", "/auth/me");
    expect(parsed(me)["demo"]).toBeNull();
    expect(parsed(await api.request("GET", "/auth/options"))).toEqual({ signUp: true, demo: true });
  });

  limiterIt(
    "a body that is not empty is a 400, before the fuse and the cap: no place taken, no demo",
    async () => {
      const before = await demos();
      const response = await startFrom(api, anIp(), json({ organizationId: randomUUID() }));
      expect(response.status).toBe(400);
      expect(await demos()).toBe(before);
      expect(await globalPlaces()).toBe(0);
    },
  );

  limiterIt("CSRF layer 1: a cross-site POST makes nothing", async () => {
    const before = await demos();
    const response = await api.request("POST", "/demo", {
      headers: {
        origin: "https://elsewhere.example.test",
        "content-type": "application/json",
        "x-forwarded-for": anIp(),
      },
      body: "{}",
    });
    expect(response.status).toBe(403);
    expect(await demos()).toBe(before);
  });
});

describe("the address buckets of POST /demo (M6): 3 an hour and 10 a day per client address", () => {
  limiterIt(
    "the 4th start in an hour from one address is refused, and takes no place in the global cap",
    async () => {
      const ip = anIp();
      const statuses: number[] = [];
      for (let index = 0; index < 4; index += 1) statuses.push((await startFrom(api, ip)).status);
      expect(statuses).toEqual([201, 201, 201, 429]);
      // The refused one never reached the handler: three places, not four.
      expect(await globalPlaces()).toBe(3);
      // Control: another address still starts one.
      expect((await startFrom(api, anIp())).status).toBe(201);
    },
  );

  limiterIt(
    "the 11th start in a day from one address is refused, even with the hour's bucket emptied",
    async () => {
      const ip = anIp();
      const statuses: number[] = [];
      for (let index = 0; index < 11; index += 1) {
        // An hour passes for this address: its hourly counter is removed, the daily one is not.
        if (index % 3 === 0)
          await owner.query("DELETE FROM rate_limits WHERE bucket = 'demo-start-address'");
        statuses.push((await startFrom(api, ip)).status);
      }
      expect(statuses.slice(0, 10).every((status) => status === 201)).toBe(true);
      expect(statuses[10]).toBe(429);
      expect(parsed(await startFrom(api, ip))["error"]).toEqual({
        code: "rate_limited",
        message: "Too many requests",
      });
    },
  );
});

describe("the global cap (M5): 20 demos a UTC day, counted only after the address buckets and the fuse", () => {
  limiterIt(
    "25 concurrent starts from 25 addresses make exactly 20 demos; the other 5 get the full answer with the next UTC midnight",
    async () => {
      const before = await demos();
      const answers = await Promise.all(Array.from({ length: 25 }, () => startFrom(api, anIp())));
      const statuses = answers.map((answer) => answer.status).sort();
      expect(statuses.filter((status) => status === 201)).toHaveLength(20);
      expect(statuses.filter((status) => status === 429)).toHaveLength(5);
      expect(await demos()).toBe(before + 20);
      const midnight = (
        await owner.query<{ at: Date }>(
          "SELECT date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '1 day' AS at",
        )
      ).rows[0]!.at;
      for (const refused of answers.filter((answer) => answer.status === 429)) {
        expect(refused.comparable()).toEqual({
          error: { code: "demo_full", message: "The demo is full" },
          reopensAt: midnight.toISOString(),
        });
        expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
      }
    },
  );

  limiterIt(
    "control: the 20th start of the day is allowed and the 21st is not, one after another",
    async () => {
      const keyHash = createHmac("sha256", api.rateLimitKey).update("global|demo-start").digest();
      await owner.query(
        `INSERT INTO rate_limits (bucket, key_hash, window_start, count)
       VALUES ('demo-start-global', $1, to_timestamp(floor(extract(epoch from now()) / ${DAY}) * ${DAY}), 19)`,
        [keyHash],
      );
      expect((await startFrom(api, anIp())).status).toBe(201);
      expect((await startFrom(api, anIp())).status).toBe(429);
    },
  );
});

describe("the storage fuse (the owner's addition at 6.1's approval, N450, N451)", () => {
  /** A second child with the fuse's reading fixed, one test long. */
  async function withFuse(reading: number | "fail", test: (server: ApiServer) => Promise<void>) {
    const server = await startApiServer(clones, clone, {
      trustedProxyHops: 1,
      demo: true,
      demoStorage: reading,
    });
    try {
      await test(server);
    } finally {
      await server.stop();
    }
  }

  limiterIt(
    "above m x L: the full answer with no time, no demo, and no place taken in the global cap",
    async () => {
      await withFuse(DEMO_STORAGE_FUSE_BYTES + 1, async (server) => {
        const before = await demos();
        const response = await startFrom(server, anIp());
        expect(response.status).toBe(429);
        expect(response.comparable()).toEqual({
          error: { code: "demo_full", message: "The demo is full" },
          reopensAt: null,
        });
        expect(await demos()).toBe(before);
        expect(await globalPlaces()).toBe(0);
        // Logins and everything else go on: the fuse closes only the demo.
        const real = await newPerson(owner, database);
        expect((await caller(() => server)(real, "GET", "/auth/me")).status).toBe(200);
      });
    },
  );

  limiterIt("it fails closed: a size that cannot be read is full", async () => {
    await withFuse("fail", async (server) => {
      const before = await demos();
      const response = await startFrom(server, anIp());
      expect(response.status).toBe(429);
      expect(parsed(response)["reopensAt"]).toBeNull();
      expect(await demos()).toBe(before);
      await server.flushLogs();
      expect(server.logs()).toContain(
        "the demo storage fuse could not read the size, so it is full",
      );
    });
  });

  limiterIt("control: exactly at m x L a demo starts (full means above)", async () => {
    await withFuse(DEMO_STORAGE_FUSE_BYTES, async (server) => {
      expect((await startFrom(server, anIp())).status).toBe(201);
    });
  });

  it("the real reading: the runtime role reads every database of the cluster, more than its own, and the route logs what it read", async () => {
    const size = await readDatabaseStorage(database);
    const own = await count("SELECT pg_database_size(current_database()) AS n");
    const databases = await count("SELECT count(*) AS n FROM pg_database");
    expect(size.databases).toBeGreaterThanOrEqual(3);
    // Other test files make and drop clones in the same cluster, so the count can move by a few between two reads.
    expect(Math.abs(size.databases - databases)).toBeLessThanOrEqual(8);
    expect(size.bytes).toBeGreaterThan(own);
    // The default child reads the real size (this cluster is far below 512 MiB) and logs it with the number of databases.
    await newDemo();
    await api.flushLogs();
    const line = api
      .logs()
      .split("\n")
      .find((entry) => entry.includes("the demo storage fuse read the database size"));
    expect(line).toBeDefined();
    const fields = JSON.parse(line!) as { databaseBytes: number; databases: number; full: boolean };
    expect(fields.full).toBe(false);
    expect(fields.databaseBytes).toBeGreaterThan(own);
    expect(fields.databases).toBeGreaterThanOrEqual(3);
  });
});

describe("POST /demo/switch: View as a person of the caller's own demo", () => {
  limiterIt(
    "switches: a new session for the person, the old cookie dead, the event written",
    async () => {
      const visitor = await newDemo();
      const [target] = await peopleOf(visitor.organizationId, visitor.userId);
      const response = await call(visitor, "POST", "/demo/switch", {
        body: json({ userId: target }),
      });
      expect(response.status, response.body).toBe(200);
      const now = visitorOf(response);
      expect(now.userId).toBe(target);
      expect(now.organizationId).toBe(visitor.organizationId);
      expect((await call(visitor, "GET", "/auth/me")).status).toBe(401);
      const me = parsed(await call(now, "GET", "/auth/me")) as { user: { id: string } };
      expect(me.user.id).toBe(target);
      expect(
        await count(
          "SELECT count(*) AS n FROM audit.audit_logs WHERE organization_id = $1 AND action = 'demo.identity_switched'",
          [visitor.organizationId],
        ),
      ).toBe(1);
    },
  );

  limiterIt(
    "ONE refusal (the generic 404) for another demo's person, a real user, an unknown id and a malformed one; nothing written",
    async () => {
      const visitor = await newDemo();
      const other = await newDemo();
      const real = await newPerson(owner, database);
      const sessions = () => count("SELECT count(*) AS n FROM sessions");
      const events = () =>
        count("SELECT count(*) AS n FROM audit.audit_logs WHERE action = 'demo.identity_switched'");
      const [sessionsBefore, eventsBefore] = [await sessions(), await events()];
      const answers = [];
      for (const userId of [other.userId, real.userId, randomUUID(), "not-a-uuid"]) {
        answers.push(await call(visitor, "POST", "/demo/switch", { body: json({ userId }) }));
      }
      for (const answer of answers) {
        expect(answer.status).toBe(404);
        expect(answer.comparable()).toEqual({ error: { code: "not_found", message: "Not found" } });
      }
      expect(await sessions()).toBe(sessionsBefore);
      expect(await events()).toBe(eventsBefore);
      // A real account switching is refused the same way.
      const answer = await call(real, "POST", "/demo/switch", {
        body: json({ userId: visitor.userId }),
      });
      expect(answer.status).toBe(404);
      // Control: the visitor's own session still works.
      expect((await call(visitor, "GET", "/auth/me")).status).toBe(200);
    },
  );

  limiterIt("a body that is not exactly a userId is a 400", async () => {
    const visitor = await newDemo();
    const answer = await call(visitor, "POST", "/demo/switch", {
      body: json({ userId: visitor.userId, organizationId: randomUUID() }),
    });
    expect(answer.status).toBe(400);
  });
});

describe("the per-demo write bucket (F1, N450; M17): 50 audited writes a demo a UTC day, whichever route and whichever person", () => {
  /** Every audited write of a demo, as the visitor sends it. The ids are any: the limiter answers before the handler reads them. */
  const writes = (organizationId: string, userId: string): [string, string, unknown][] => [
    ["POST", at(organizationId, "/projects"), { name: `p-${randomBytes(4).toString("hex")}` }],
    ["PATCH", at(organizationId, `/projects/${randomUUID()}`), { name: "renamed" }],
    ["DELETE", at(organizationId, `/projects/${randomUUID()}`), undefined],
    ["POST", at(organizationId, "/invitations"), { email: "someone@demo.example", role: "member" }],
    ["DELETE", at(organizationId, `/invitations/${randomUUID()}`), undefined],
    ["PATCH", at(organizationId, `/members/${randomUUID()}`), { role: "viewer" }],
    ["DELETE", at(organizationId, `/members/${randomUUID()}`), undefined],
    ["DELETE", at(organizationId, "/membership"), undefined],
    ["PATCH", at(organizationId, "/settings"), { name: "Renamed demo" }],
    ["POST", "/demo/switch", { userId }],
  ];

  limiterIt(
    "with the bucket at 50, every audited route is refused with the limiter's 429, and nothing is written",
    async () => {
      const visitor = await newDemo();
      await fillDemoBucket("demo-write", visitor.organizationId, 50);
      const events = () =>
        count("SELECT count(*) AS n FROM audit.audit_logs WHERE organization_id = $1", [
          visitor.organizationId,
        ]);
      const before = await events();
      for (const [method, path, body] of writes(visitor.organizationId, visitor.userId)) {
        const answer = await call(
          visitor,
          method,
          path,
          body === undefined ? {} : { body: json(body) },
        );
        expect(answer.status, `${method} ${path}`).toBe(429);
        expect(parsed(answer)["error"]).toEqual({
          code: "rate_limited",
          message: "Too many requests",
        });
      }
      expect(await events()).toBe(before);
      // Control: a read is not a write, and is not counted.
      expect((await call(visitor, "GET", at(visitor.organizationId, "/projects"))).status).toBe(
        200,
      );
    },
  );

  limiterIt(
    "control: the 50th write passes and the 51st is refused, across two routes and two people",
    async () => {
      const visitor = await newDemo();
      await fillDemoBucket("demo-write", visitor.organizationId, 48);
      const admin = (
        await owner.query<{ user_id: string }>(
          "SELECT user_id::text FROM memberships WHERE organization_id = $1 AND role = 'admin' LIMIT 1",
          [visitor.organizationId],
        )
      ).rows[0]!.user_id;
      const switched = await call(visitor, "POST", "/demo/switch", {
        body: json({ userId: admin }),
      });
      expect(switched.status).toBe(200); // the 49th, by the owner
      const person = visitorOf(switched);
      const create = () =>
        call(person, "POST", at(visitor.organizationId, "/projects"), {
          body: json({ name: `p-${randomBytes(4).toString("hex")}` }),
        });
      expect((await create()).status).toBe(201); // the 50th, by the admin
      expect((await create()).status).toBe(429); // the 51st
    },
  );

  limiterIt("control: a real organization's writes count nothing in a demo bucket", async () => {
    const organizationId = (await newOrganization(owner)).id;
    const real = await newPerson(owner, database, organizationId, "owner");
    for (let index = 0; index < 3; index += 1) {
      const answer = await call(real, "POST", at(organizationId, "/projects"), {
        body: json({ name: `p-${randomBytes(4).toString("hex")}` }),
      });
      expect(answer.status).toBe(201);
    }
    expect(await count("SELECT count(*) AS n FROM rate_limits WHERE bucket LIKE 'demo-%'")).toBe(0);
    expect(
      await count("SELECT count(*) AS n FROM rate_limits WHERE bucket = 'project-write-user'"),
    ).toBe(1);
  });

  limiterIt(
    "at most 10 invitations a demo a day: the 11th is refused while other writes still pass",
    async () => {
      const visitor = await newDemo();
      await fillDemoBucket("demo-invitation", visitor.organizationId, 10);
      const invite = await call(visitor, "POST", at(visitor.organizationId, "/invitations"), {
        body: json({ email: `x${randomBytes(4).toString("hex")}@demo.example`, role: "member" }),
      });
      expect(invite.status).toBe(429);
      const project = await call(visitor, "POST", at(visitor.organizationId, "/projects"), {
        body: json({ name: `p-${randomBytes(4).toString("hex")}` }),
      });
      expect(project.status).toBe(201);
    },
  );
});

describe("the reserved demo domain (M9)", () => {
  const ADDRESS_REFUSED = {
    error: { code: "address_domain_refused", message: "This address cannot be invited here" },
  };

  limiterIt("a demo organization invites only at @demo.example", async () => {
    const visitor = await newDemo();
    const invite = (email: string) =>
      call(visitor, "POST", at(visitor.organizationId, "/invitations"), {
        body: json({ email, role: "member" }),
      });
    const outside = `real-${randomBytes(4).toString("hex")}@example.test`;
    const refused = await invite(outside);
    expect(refused.status).toBe(400);
    expect(refused.comparable()).toEqual(ADDRESS_REFUSED);
    expect(refused.body).not.toContain(outside);
    for (const email of [`x@sub.demo.example`, `x@demo.example.test`, "@demo.example"]) {
      expect((await invite(email)).status, email).toBe(400);
    }
    // Control: the reserved domain, in any case.
    expect((await invite(`Ada-${randomBytes(4).toString("hex")}@Demo.Example`)).status).toBe(201);
  });

  limiterIt("a real organization never invites under the reserved domain", async () => {
    const organizationId = (await newOrganization(owner)).id;
    const real = await newPerson(owner, database, organizationId, "owner");
    const invite = (email: string) =>
      call(real, "POST", at(organizationId, "/invitations"), {
        body: json({ email, role: "member" }),
      });
    for (const email of ["a@demo.example", "b@DEMO.example", "c@team.demo.example"]) {
      const answer = await invite(email);
      expect(answer.status, email).toBe(400);
      expect(answer.comparable()).toEqual(ADDRESS_REFUSED);
    }
    // Control: an ordinary address.
    expect((await invite(`real-${randomBytes(4).toString("hex")}@example.test`)).status).toBe(201);
  });

  limiterIt(
    "sign-up refuses an address under the reserved domain (400), and takes an ordinary one (202, control)",
    async () => {
      const signUp = (email: string) =>
        api.request("POST", "/auth/sign-up", {
          headers: {
            origin: API_ORIGIN,
            "content-type": "application/json",
            "x-forwarded-for": anIp(),
          },
          body: json({ name: "A person", email }),
        });
      expect((await signUp(`s${randomBytes(4).toString("hex")}@demo.example`)).status).toBe(400);
      expect((await signUp(`s${randomBytes(4).toString("hex")}@example.test`)).status).toBe(202);
    },
  );
});

describe("what a demo account is refused, and what it may do", () => {
  const DEMO_ACCOUNT = {
    error: { code: "demo_account", message: "A demo account cannot do this" },
  };

  limiterIt(
    "change password: 403 demo_account, before any hash; control: a real account's wrong password is the usual 400",
    async () => {
      const visitor = await newDemo();
      const body = json({
        currentPassword: "x",
        newPassword: `${randomBytes(18).toString("base64url")}Aa1!`,
      });
      const answer = await call(visitor, "POST", "/auth/change-password", { body });
      expect(answer.status).toBe(403);
      expect(answer.comparable()).toEqual(DEMO_ACCOUNT);
      const real = await newPerson(owner, database);
      const control = await call(real, "POST", "/auth/change-password", { body });
      expect(control.status).toBe(400);
      expect(parsed(control)["error"]).toMatchObject({ code: "invalid_current_password" });
    },
  );

  limiterIt(
    "create an organization (M12): 403 demo_account and none made; control: a real account makes one",
    async () => {
      const visitor = await newDemo();
      const organizations = () => count("SELECT count(*) AS n FROM organizations");
      const before = await organizations();
      const answer = await call(visitor, "POST", "/organizations", {
        body: json({ name: "Mine now" }),
      });
      expect(answer.status).toBe(403);
      expect(answer.comparable()).toEqual(DEMO_ACCOUNT);
      expect(await organizations()).toBe(before);
      const real = await newPerson(owner, database);
      expect(
        (await call(real, "POST", "/organizations", { body: json({ name: "Real" }) })).status,
      ).toBe(201);
    },
  );

  limiterIt(
    "forgot-password and resend (M13): the same 202, and no job for a demo person; control: a real account gets one",
    async () => {
      const visitor = await newDemo();
      const { email } = (
        await owner.query<{ email: string }>("SELECT email FROM users WHERE id = $1", [
          visitor.userId,
        ])
      ).rows[0]!;
      expect(email.endsWith("@demo.example")).toBe(true);
      const jobsFor = (userId: string) =>
        count(
          "SELECT count(*) AS n FROM pgboss.job WHERE name = 'email.send' AND data->>'userId' = $1",
          [userId],
        );
      const ask = (path: string, address: string) =>
        api.request("POST", path, {
          headers: {
            origin: API_ORIGIN,
            "content-type": "application/json",
            "x-forwarded-for": anIp(),
          },
          body: json({ email: address }),
        });
      for (const path of ["/auth/forgot-password", "/auth/resend-verification"]) {
        const answer = await ask(path, email);
        expect(answer.status, path).toBe(202);
        expect(answer.comparable()).toEqual({ status: "check_email" });
      }
      expect(await jobsFor(visitor.userId)).toBe(0);
      const real = await newPerson(owner, database);
      expect((await ask("/auth/forgot-password", real.email)).status).toBe(202);
      expect(await jobsFor(real.userId)).toBe(1);
    },
  );

  limiterIt("log out everywhere is allowed (N449 Q4): 204, and the session is gone", async () => {
    const visitor = await newDemo();
    expect((await call(visitor, "POST", "/auth/logout-all")).status).toBe(204);
    expect((await call(visitor, "GET", "/auth/me")).status).toBe(401);
  });
});
