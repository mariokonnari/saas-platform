import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { authMeResponseSchema } from "@saas/shared";
import { withUnscoped, type Database } from "../src/index.js";
import {
  API_ORIGIN,
  COOKIE_NAME,
  cookieFor,
  digestOf,
  fingerprint,
  rawSessionId,
  sessionFor,
  startApiServer,
  type ApiResponse,
  type ApiServer,
} from "./support/api-server.js";
import { spellings } from "./support/auth.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { addMember, newOrganization, newProject, newUser, openDatabase } from "./support/seed.js";

// The session cookie and lookup, through the real API on a real database (auth stop 3b; ADR 0003, ADR 0013). The API runs as a child
// process over real HTTP; sessions are made through the data layer as the runtime role; rows are backdated as the migration role, with no
// sleeps. Every secret is made at run time.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let api: ApiServer;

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
}, 120_000);
beforeEach((context) => {
  context.onTestFailed(() => {
    console.error(`--- the API child's log ---\n${api.logs()}`);
  });
});

const me = (cookie?: string) =>
  api.request("GET", "/auth/me", cookie === undefined ? {} : { headers: { cookie } });
const newSession = async () => {
  const user = await newUser(owner);
  return { user, ...(await sessionFor(database, user.id)) };
};
const rowOf = async (idHash: Buffer) =>
  (
    await owner.query<{ xmin: string; last_seen_at: Date; idle_expires_at: Date }>(
      "SELECT xmin::text AS xmin, last_seen_at, idle_expires_at FROM sessions WHERE id_hash = $1",
      [idHash],
    )
  ).rows[0]!;
const setCookieOf = (response: ApiResponse) => response.headers["set-cookie"] ?? [];
const SAME_ORIGIN = { origin: API_ORIGIN };
const JSON_HEADERS = { ...SAME_ORIGIN, "content-type": "application/json" };

describe("the cookie the real code sets", () => {
  const issue = async () => {
    const user = await newUser(owner);
    const response = await api.request("POST", "/test/session", {
      headers: JSON_HEADERS,
      body: JSON.stringify({ userId: user.id }),
    });
    expect(response.status).toBe(200);
    const [header] = setCookieOf(response);
    const value = /^__Host-sid=([^;]+)/.exec(header!)![1]!;
    return { user, header: header!, value, response };
  };

  it(
    "has the attributes of ADR 0013, and Max-Age is the absolute lifetime",
    async () => {
      const { header, value } = await issue();
      expect(
        header
          .split("; ")
          .slice(1)
          .map((a) => a.toLowerCase())
          .sort(),
      ).toEqual(["httponly", "max-age=2592000", "path=/", "samesite=lax", "secure"].sort());
      expect(header.toLowerCase()).not.toContain("domain=");
      expect(Buffer.from(value, "base64url")).toHaveLength(32);
    },
    SLOW.timeout,
  );

  it(
    "only the SHA-256 of the id reaches the database, and the id is in no column of the row",
    async () => {
      const { user, value } = await issue();
      const { rows } = await owner.query<{ id_hash: Buffer; row: string }>(
        "SELECT id_hash, s::text AS row FROM sessions s WHERE user_id = $1",
        [user.id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id_hash.equals(digestOf(value))).toBe(true);
      for (const spelling of spellings(value)) expect(rows[0]!.row).not.toContain(spelling);
    },
    SLOW.timeout,
  );

  it(
    "the cookie it sets opens a session (the two halves agree)",
    async () => {
      const { value } = await issue();
      expect((await me(cookieFor(value))).status).toBe(200);
    },
    SLOW.timeout,
  );
});

describe("GET /auth/me", () => {
  it(
    "control: a valid session gets the user and the CSRF token, in the shared schema, uncacheable",
    async () => {
      const { user, token, cookie } = await newSession();
      const response = await me(cookie);
      expect(response.status).toBe(200);
      expect(authMeResponseSchema.parse(JSON.parse(response.body))).toEqual({
        user: { id: user.id, name: user.name, email: user.email, emailVerifiedAt: null },
        csrfToken: token,
        // A real account has no demo (going-public stop 6.2).
        demo: null,
      });
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(setCookieOf(response)).toEqual([]);
    },
    SLOW.timeout,
  );

  it(
    "a verified address is sent as an ISO time",
    async () => {
      const { user, cookie } = await newSession();
      await owner.query("UPDATE users SET email_verified_at = now() WHERE id = $1", [user.id]);
      const body = authMeResponseSchema.parse(JSON.parse((await me(cookie)).body));
      expect(Date.parse(body.user.emailVerifiedAt!)).not.toBeNaN();
    },
    SLOW.timeout,
  );

  it(
    "a query string is refused with a generic 400",
    async () => {
      const { cookie } = await newSession();
      const response = await api.request("GET", "/auth/me?a=1", { headers: { cookie } });
      expect(response.status).toBe(400);
    },
    SLOW.timeout,
  );
});

describe("one identical 401, which clears the cookie", () => {
  const cases: [string, () => Promise<string | undefined>][] = [
    ["no cookie", async () => undefined],
    ["a malformed cookie", async () => cookieFor("not-a-session-id")],
    ["an unknown, well-formed id", async () => cookieFor(rawSessionId())],
    [
      "a deleted session",
      async () => {
        const { idHash, cookie } = await newSession();
        await withUnscoped(database, (scope) => scope.sessions.delete(idHash));
        return cookie;
      },
    ],
    [
      "an idle-expired session (backdated)",
      async () => {
        const { idHash, cookie } = await newSession();
        await owner.query(
          "UPDATE sessions SET idle_expires_at = now() - interval '1 second' WHERE id_hash = $1",
          [idHash],
        );
        return cookie;
      },
    ],
    [
      "an absolutely expired session (backdated)",
      async () => {
        const { idHash, cookie } = await newSession();
        await owner.query(
          "UPDATE sessions SET idle_expires_at = now() - interval '2 days', absolute_expires_at = now() - interval '1 day' WHERE id_hash = $1",
          [idHash],
        );
        return cookie;
      },
    ],
  ];

  let reference: ApiResponse;
  beforeAll(async () => {
    reference = await me();
  }, SLOW.timeout);

  it.each(cases)(
    "%s",
    async (_name, make) => {
      const response = await me(await make());
      expect(response.status).toBe(401);
      expect(response.comparable()).toEqual({
        error: { code: "unauthorized", message: "Authentication required" },
      });
      expect(response.comparable()).toEqual(reference.comparable());
      expect(setCookieOf(response)).toEqual(setCookieOf(reference));
      expect(response.headers["cache-control"]).toBe("no-store");
    },
    SLOW.timeout,
  );

  it("the cookie is really cleared: the same name, emptied and expired, with the attributes a browser needs", () => {
    const [header] = setCookieOf(reference);
    expect(header).toMatch(new RegExp(`^${COOKIE_NAME}=;`));
    const attributes = header!.split("; ").map((a) => a.toLowerCase());
    expect(attributes).toEqual(
      expect.arrayContaining(["path=/", "httponly", "secure", "samesite=lax"]),
    );
    expect(
      attributes.some((a) => a === "max-age=0" || a.startsWith("expires=thu, 01 jan 1970")),
    ).toBe(true);
  });

  it(
    "control: the same session answers 200 until the moment its row is backdated",
    async () => {
      const { idHash, cookie } = await newSession();
      expect((await me(cookie)).status).toBe(200);
      await owner.query(
        "UPDATE sessions SET idle_expires_at = now() - interval '1 second' WHERE id_hash = $1",
        [idHash],
      );
      expect((await me(cookie)).status).toBe(401);
    },
    SLOW.timeout,
  );
});

describe("the database's clock and the configured lifetimes", () => {
  it(
    "within the touch interval a read writes nothing to the row",
    async () => {
      const { idHash, cookie } = await newSession();
      const before = await rowOf(idHash);
      expect((await me(cookie)).status).toBe(200);
      expect((await rowOf(idHash)).xmin).toBe(before.xmin);
    },
    SLOW.timeout,
  );

  it(
    "after the touch interval a read slides the idle expiry, using the configured idle lifetime",
    async () => {
      const { idHash, cookie } = await newSession();
      await owner.query(
        "UPDATE sessions SET last_seen_at = now() - interval '10 minutes', idle_expires_at = now() + interval '1 day' WHERE id_hash = $1",
        [idHash],
      );
      expect((await me(cookie)).status).toBe(200);
      const { rows } = await owner.query<{ seconds: number }>(
        "SELECT extract(epoch FROM idle_expires_at - now())::float AS seconds FROM sessions WHERE id_hash = $1",
        [idHash],
      );
      expect(rows[0]!.seconds).toBeGreaterThan(7 * 24 * 3600 - 300);
      expect(rows[0]!.seconds).toBeLessThanOrEqual(7 * 24 * 3600);
    },
    SLOW.timeout,
  );
});

describe("a public route never touches the session table", () => {
  const stale = async () => {
    const session = await newSession();
    await owner.query(
      "UPDATE sessions SET last_seen_at = now() - interval '10 minutes' WHERE id_hash = $1",
      [session.idHash],
    );
    return { ...session, before: await rowOf(session.idHash) };
  };

  it(
    "GET /health and a public POST with a valid cookie leave a row that was due for a slide untouched",
    async () => {
      const { idHash, cookie, before } = await stale();
      expect((await api.request("GET", "/health", { headers: { cookie } })).status).toBe(200);
      expect(
        (await api.request("POST", "/test/public", { headers: { ...SAME_ORIGIN, cookie } })).status,
      ).toBe(200);
      expect((await rowOf(idHash)).xmin).toBe(before.xmin);
    },
    SLOW.timeout,
  );

  it(
    "control: a session route with the same kind of row does slide it",
    async () => {
      const { idHash, cookie, before } = await stale();
      expect((await me(cookie)).status).toBe(200);
      expect((await rowOf(idHash)).xmin).not.toBe(before.xmin);
    },
    SLOW.timeout,
  );
});

describe("the route audit: no GET handler changes data", () => {
  const realGets = async () => {
    const response = await api.request("GET", "/test/routes");
    const table = JSON.parse(response.body) as { method: string; url: string }[];
    // Test-only routes live under /test/ and, since the authorization foundation's stop 2, under the organization prefix too
    // (registered inside the real group by the test server). A real organization GET route (the audit log read, stop 3) needs a
    // member who may use it, so the audit below calls each one as the owner of an organization, on that organization's path.
    const testOnly = (url: string) =>
      url.startsWith("/test/") || url.startsWith("/organizations/:organizationId/test/");
    return table.filter((r) => r.method === "GET" && !testOnly(r.url)).map((r) => r.url);
  };

  it(
    "lists the real GET routes (so a new one is a visible edit of this test)",
    async () => {
      expect((await realGets()).sort()).toEqual([
        "/auth/me",
        "/auth/options", // going-public stop 2: whether sign-up is open, read from the setting, no database
        "/health",
        "/organizations",
        "/organizations/:organizationId/audit-events",
        "/organizations/:organizationId/invitations",
        "/organizations/:organizationId/members",
        "/organizations/:organizationId/membership",
        "/organizations/:organizationId/projects",
        "/organizations/:organizationId/projects/:projectId",
        "/organizations/:organizationId/settings",
      ]);
    },
    SLOW.timeout,
  );

  it(
    "every real GET route leaves every table of the database identical",
    async () => {
      const { user, cookie } = await newSession();
      const organization = await newOrganization(owner);
      await addMember(owner, organization.id, user.id, "owner");
      // A project of that organization, so `GET …/projects/:projectId` (projects stop 3) reads a real row and answers 200.
      const project = await newProject(owner, organization.id, user.id);
      const before = await fingerprint(owner);
      for (const url of await realGets()) {
        const path = url
          .replace(":organizationId", organization.id)
          .replace(":projectId", project.id);
        expect((await api.request("GET", path, { headers: { cookie } })).status, url).toBe(200);
      }
      expect(await fingerprint(owner)).toEqual(before);
    },
    SLOW.timeout,
  );

  it(
    "the one write a GET can cause is the guard's slide of last_seen_at and idle_expires_at, by design (ADR 0003 rule 5)",
    async () => {
      const { idHash, cookie } = await newSession();
      await owner.query(
        "UPDATE sessions SET last_seen_at = now() - interval '10 minutes' WHERE id_hash = $1",
        [idHash],
      );
      const before = await owner.query("SELECT * FROM sessions WHERE id_hash = $1", [idHash]);
      expect((await me(cookie)).status).toBe(200);
      const after = await owner.query("SELECT * FROM sessions WHERE id_hash = $1", [idHash]);
      const changed = Object.keys(before.rows[0] as object).filter(
        (key) =>
          JSON.stringify((before.rows[0] as Record<string, unknown>)[key]) !==
          JSON.stringify((after.rows[0] as Record<string, unknown>)[key]),
      );
      expect(changed.sort()).toEqual(["idle_expires_at", "last_seen_at"]);
    },
    SLOW.timeout,
  );

  it(
    "control: the fingerprint does see a change",
    async () => {
      const before = await fingerprint(owner);
      await newSession();
      expect(await fingerprint(owner)).not.toEqual(before);
    },
    SLOW.timeout,
  );
});

describe("HEAD and OPTIONS on the real app", () => {
  it(
    "HEAD runs the same guard as GET: 401 with no session, 200 with one, no body",
    async () => {
      const { cookie } = await newSession();
      expect((await api.request("HEAD", "/auth/me")).status).toBe(401);
      const response = await api.request("HEAD", "/auth/me", { headers: { cookie } });
      expect(response.status).toBe(200);
      expect(response.body).toBe("");
    },
    SLOW.timeout,
  );

  it(
    "OPTIONS finds no route, with or without a session",
    async () => {
      const { cookie } = await newSession();
      expect((await api.request("OPTIONS", "/auth/me", { headers: { cookie } })).status).toBe(404);
      expect((await api.request("OPTIONS", "/test/guarded", { headers: { cookie } })).status).toBe(
        404,
      );
    },
    SLOW.timeout,
  );
});

describe("no raw id, token or digest in any log line (the real logger, at trace level)", () => {
  it(
    "a full request with a real session writes none of its secrets",
    async () => {
      const { rawId, token, cookie, idHash } = await newSession();
      const before = api.logs().length;
      expect((await me(cookie)).status).toBe(200);
      const unknown = rawSessionId();
      expect((await me(cookieFor(unknown))).status).toBe(401);
      expect(
        (
          await api.request("POST", "/test/guarded", {
            headers: { ...SAME_ORIGIN, cookie, "x-csrf-token": token },
          })
        ).status,
      ).toBe(200);
      await api.flushLogs();
      const written = api.logs().slice(before);
      expect(written).toContain("request completed");
      for (const secret of [
        rawId,
        unknown,
        token,
        idHash.toString("hex"),
        idHash.toString("base64"),
      ]) {
        expect(written).not.toContain(secret);
      }
    },
    SLOW.timeout,
  );

  it(
    "a handler that logs them under their names has them redacted",
    async () => {
      const [sid, session, csrf] = [rawSessionId(), rawSessionId(), rawSessionId()];
      const visible = rawSessionId();
      const response = await api.request("POST", "/test/log", {
        headers: JSON_HEADERS,
        body: JSON.stringify({ sid, session, csrf, harmless: visible }),
      });
      expect(response.status).toBe(200);
      await api.flushLogs();
      const written = api.logs();
      for (const secret of [sid, session, csrf]) expect(written).not.toContain(secret);
      expect(written).toContain(visible); // the control: the log was read, and the line is there
    },
    SLOW.timeout,
  );
});
