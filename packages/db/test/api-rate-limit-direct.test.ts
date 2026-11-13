import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  API_ORIGIN,
  startApiServer,
  withinOneWindow,
  type ApiResponse,
  type ApiServer,
} from "./support/api-server.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// The limiter with no proxy trusted, the way the API runs by default (auth stop 4). Its own file, because a child process has one setting
// of TRUSTED_PROXY_HOPS: a spoofed X-Forwarded-For must be ignored. And the limiter-down case on a real database.

const SLOW = { timeout: 120_000 };
/** A test of the limiter: a wall-clock window boundary cannot decide it. */
const limiterIt = (name: string, body: () => Promise<void>, timeout: number) =>
  it(name, () => withinOneWindow(owner, body), timeout);
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let api: ApiServer;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  api = await startApiServer(clones, clone);
}, SLOW.timeout);
afterAll(async () => {
  await api?.stop();
  await owner?.end();
  await clones.finish();
}, 120_000);
beforeEach(async (context) => {
  context.onTestFailed(() => {
    console.error(`--- the API child's log ---\n${api.logs()}`);
  });
  await owner.query("DELETE FROM rate_limits");
});

const spoofed = () => `203.0.113.${randomBytes(1)[0]}`;
const anEmail = () => `person-${randomBytes(4).toString("hex")}@example.test`;
const login = (headers: Record<string, string> = {}): Promise<ApiResponse> =>
  api.request("POST", "/test/limited/login", {
    headers: { origin: API_ORIGIN, "content-type": "application/json", ...headers },
    body: JSON.stringify({ email: anEmail() }),
  });

describe("0 trusted hops: X-Forwarded-For is ignored", () => {
  limiterIt(
    "a different spoofed address on every request is still one client, and is refused at the limit",
    async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 31; i += 1) {
        statuses.push((await login({ "x-forwarded-for": spoofed() })).status);
      }
      expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
      expect(statuses[30]).toBe(429);
    },
    SLOW.timeout,
  );

  limiterIt(
    "the spoofed address never becomes a counter: all the requests are one row",
    async () => {
      for (let i = 0; i < 5; i += 1) await login({ "x-forwarded-for": spoofed() });
      const { rows } = await owner.query<{ count: number }>(
        "SELECT count FROM rate_limits WHERE bucket = 'login-address'",
      );
      expect(rows).toEqual([{ count: 5 }]);
    },
    SLOW.timeout,
  );

  limiterIt(
    "control: with no header at all it is the same one client",
    async () => {
      await login();
      await login({ "x-forwarded-for": spoofed() });
      const { rows } = await owner.query(
        "SELECT count FROM rate_limits WHERE bucket = 'login-address'",
      );
      expect(rows).toEqual([{ count: 2 }]);
    },
    SLOW.timeout,
  );
});

describe("the limiter's own database call fails, on a real database", () => {
  const runs = async () =>
    (JSON.parse((await api.request("GET", "/test/limited/runs")).body) as { runs: number }).runs;

  limiterIt(
    "fails closed with 503 and the handler does not run; the control after the grant is back is a normal answer",
    async () => {
      const before = await runs();
      await owner.query("REVOKE INSERT ON rate_limits FROM saas_runtime");
      let refused: ApiResponse;
      try {
        refused = await login();
      } finally {
        await owner.query("GRANT INSERT ON rate_limits TO saas_runtime");
      }
      expect(refused.status).toBe(503);
      expect(refused.headers["retry-after"]).toBe("30");
      expect(refused.comparable()).toEqual({
        error: { code: "temporarily_unavailable", message: "Temporarily unavailable" },
      });
      expect(await runs()).toBe(before);
      expect((await login()).status).toBe(200);
    },
    SLOW.timeout,
  );
});
