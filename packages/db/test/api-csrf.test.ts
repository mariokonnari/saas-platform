import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { Database } from "../src/index.js";
import {
  API_ORIGIN,
  csrfToken,
  sessionFor,
  startApiServer,
  type ApiResponse,
  type ApiServer,
} from "./support/api-server.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";

// The CSRF matrix, through the real API on a real database, on a test-only session route added through the seam (auth stop 3b; ADR 0013 D3
// and its two layers). Each refusal is compared with the valid request beside it, which is the control.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let api: ApiServer;

interface Session {
  userId: string;
  token: string;
  cookie: string;
}
let mine: Session;
let other: Session;

const open = async (): Promise<Session> => {
  const user = await newUser(owner);
  const { token, cookie } = await sessionFor(database, user.id);
  return { userId: user.id, token, cookie };
};

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 2);
  database = app.database;
  api = await startApiServer(clones, clone);
  mine = await open();
  other = await open();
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

const REFUSED = { error: { code: "csrf_rejected", message: "Request rejected" } };
const JSON_BODY = "{}";

function send(headers: Record<string, string>, options: { method?: string; body?: string } = {}) {
  return api.request(
    options.method ?? "POST",
    "/test/guarded",
    options.body === undefined ? { headers } : { headers, body: options.body },
  );
}
const valid = (): Record<string, string> => ({
  origin: API_ORIGIN,
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
  cookie: mine.cookie,
  "x-csrf-token": mine.token,
});
const without = (name: string) => {
  const headers = valid();
  delete headers[name];
  return headers;
};
const expectRefused = (response: ApiResponse) => {
  expect(response.status).toBe(403);
  expect(response.comparable()).toEqual(REFUSED);
};

describe("the valid request (the control of every row below)", () => {
  it(
    "is accepted and sees the identity of the session",
    async () => {
      const response = await send(valid(), { body: JSON_BODY });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ userId: mine.userId });
    },
    SLOW.timeout,
  );

  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "%s",
    async (method) => {
      expect((await send(valid(), { method, body: JSON_BODY })).status).toBe(200);
    },
    SLOW.timeout,
  );

  it(
    "Origin alone, and Sec-Fetch-Site alone, are each enough for layer 1",
    async () => {
      expect((await send(without("sec-fetch-site"), { body: JSON_BODY })).status).toBe(200);
      expect((await send(without("origin"), { body: JSON_BODY })).status).toBe(200);
    },
    SLOW.timeout,
  );
});

describe("layer 2: the token", () => {
  it(
    "a missing X-CSRF-Token is refused",
    async () => {
      expectRefused(await send(without("x-csrf-token"), { body: JSON_BODY }));
    },
    SLOW.timeout,
  );

  it(
    "a wrong token is refused",
    async () => {
      expectRefused(await send({ ...valid(), "x-csrf-token": csrfToken() }, { body: JSON_BODY }));
    },
    SLOW.timeout,
  );

  it(
    "the token of another user's session is refused",
    async () => {
      expectRefused(await send({ ...valid(), "x-csrf-token": other.token }, { body: JSON_BODY }));
    },
    SLOW.timeout,
  );

  it(
    "control: that token is accepted with its own session",
    async () => {
      const response = await send(
        { ...valid(), cookie: other.cookie, "x-csrf-token": other.token },
        { body: JSON_BODY },
      );
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ userId: other.userId });
    },
    SLOW.timeout,
  );

  it.each(["PUT", "PATCH", "DELETE"])(
    "%s with no token is refused too",
    async (method) => {
      expectRefused(await send(without("x-csrf-token"), { method, body: JSON_BODY }));
    },
    SLOW.timeout,
  );
});

describe("layer 1: fetch metadata and Origin", () => {
  it(
    "a foreign Origin is refused",
    async () => {
      expectRefused(
        await send({ ...valid(), origin: "https://evil.example.test" }, { body: JSON_BODY }),
      );
    },
    SLOW.timeout,
  );

  it(
    "both headers absent is refused, even with a valid cookie and token",
    async () => {
      const headers = valid();
      delete headers["origin"];
      delete headers["sec-fetch-site"];
      expectRefused(await send(headers, { body: JSON_BODY }));
    },
    SLOW.timeout,
  );

  it(
    "a cross-site Sec-Fetch-Site is refused",
    async () => {
      expectRefused(
        await send({ ...valid(), "sec-fetch-site": "cross-site" }, { body: JSON_BODY }),
      );
    },
    SLOW.timeout,
  );

  it(
    "D3 and not OR: a cross-site fetch with the app's Origin, and same-origin with a foreign Origin, are refused",
    async () => {
      expectRefused(
        await send({ ...valid(), "sec-fetch-site": "cross-site" }, { body: JSON_BODY }),
      );
      expectRefused(
        await send({ ...valid(), origin: "https://evil.example.test" }, { body: JSON_BODY }),
      );
    },
    SLOW.timeout,
  );
});

describe("the content type", () => {
  it(
    "a form content type is refused, even with a valid session and token",
    async () => {
      expectRefused(
        await send(
          { ...valid(), "content-type": "application/x-www-form-urlencoded" },
          { body: "a=1" },
        ),
      );
    },
    SLOW.timeout,
  );

  it(
    "a body with no Content-Type is refused",
    async () => {
      expectRefused(await send(without("content-type"), { body: JSON_BODY }));
    },
    SLOW.timeout,
  );
});

describe("a body-less request still goes through both layers (the owner's condition, note N214)", () => {
  it(
    "control: no body and no Content-Type, with everything else valid, is accepted",
    async () => {
      expect((await send(without("content-type"))).status).toBe(200);
    },
    SLOW.timeout,
  );

  it(
    "a foreign Origin is refused",
    async () => {
      const headers = without("content-type");
      expectRefused(await send({ ...headers, origin: "https://evil.example.test" }));
    },
    SLOW.timeout,
  );

  it(
    "a missing token is refused",
    async () => {
      const headers = without("content-type");
      delete headers["x-csrf-token"];
      expectRefused(await send(headers));
    },
    SLOW.timeout,
  );
});

describe("the session comes between the layers", () => {
  it(
    "with a good Origin and no session the answer is 401, not 403",
    async () => {
      const response = await send({ origin: API_ORIGIN });
      expect(response.status).toBe(401);
    },
    SLOW.timeout,
  );

  it(
    "with a bad Origin and no session the answer is 403: nothing was read",
    async () => {
      expectRefused(await send({ origin: "https://evil.example.test" }));
    },
    SLOW.timeout,
  );
});

describe("every CSRF failure looks the same", () => {
  it(
    "every refusal is one status and one body, and none says which check refused it",
    async () => {
      const failures = await Promise.all([
        send(without("x-csrf-token"), { body: JSON_BODY }),
        send({ ...valid(), "x-csrf-token": other.token }, { body: JSON_BODY }),
        send({ ...valid(), origin: "https://evil.example.test" }, { body: JSON_BODY }),
        send({ ...valid(), "sec-fetch-site": "cross-site" }, { body: JSON_BODY }),
        send({ ...valid(), "content-type": "text/plain" }, { body: "x" }),
      ]);
      for (const failure of failures) expectRefused(failure);
    },
    SLOW.timeout,
  );
});

describe("the exemptions of the real app", () => {
  it(
    "every route has a CSRF status, every non-safe route is checked, and the exempt list is empty",
    async () => {
      const response = await api.request("GET", "/test/routes");
      const table = JSON.parse(response.body) as { method: string; url: string; csrf: string }[];
      expect(table.length).toBeGreaterThan(0);
      for (const route of table) {
        expect(route.csrf, `${route.method} ${route.url}`).toBe(
          ["GET", "HEAD"].includes(route.method) ? "safe" : "checked",
        );
      }
      expect(table.filter((route) => route.csrf === "exempt")).toEqual([]);
    },
    SLOW.timeout,
  );
});
